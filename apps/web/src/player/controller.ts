// The single native audio controller. One HTMLAudioElement is created once
// and survives every route change; views reflect its state through the
// player store instead of building independent players.

import {
  addLast,
  advanceAfterCompletion,
  clearQueue,
  currentEntry,
  cycleRepeat,
  moveEntry,
  playEntry,
  playNext,
  playTracks,
  removeEntry,
  skipNext,
  skipPrevious,
  toggleShuffle,
  type QueueEntry,
  type TrackMeta,
} from './queue';
import { initialPlayerState, playerStore } from './store';
import {
  clearSnapshot,
  loadSnapshot,
  saveSnapshot,
  type PlayerSnapshot,
} from './persistence';
import { syncMediaSession, syncMediaSessionPosition } from './mediaSession';
import { artworkUrl, trackMediaUrl } from '../api/queries';
import { recordPlaybackEvent } from '../api';
import {
  applyPositionSample,
  createOccurrence,
  markReported,
  markSeeked,
  qualifies,
  type OccurrenceState,
} from './playAccumulator';
import { ReportQueue, type ReportOutcome } from './reportQueue';

const SAVE_INTERVAL_MS = 5000;

// Every occurrence reports under a fresh UUID; the server deduplicates
// retries by that identifier.
function newOccurrenceId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // Non-browser test environments: shape the value as a UUID without
  // pretending to be cryptographically random.
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 32; i += 1) {
    out += hex[Math.floor(Math.random() * 16)];
  }
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

class PlayerController {
  private audio: HTMLAudioElement | null = null;
  private accountId: string | null = null;
  private pendingSeekMs: number | null = null;
  private loadedUid: string | null = null;
  private lastSaveAt = 0;
  private boundUnload = false;
  // Bumped on every load and on reset so asynchronous outcomes from a
  // superseded request (autoplay rejections, sign-out races) are recognized
  // as stale and dropped instead of clobbering newer playback state.
  private loadGeneration = 0;
  // The listening occurrence being accumulated. Occurrences that qualify
  // move into the report queue, which survives track changes until
  // delivered and binds every report to the originating Tanzin account.
  private occurrence: OccurrenceState | null = null;
  private seekingInFlight = false;
  private reports = new ReportQueue((report) => this.sendReport(report));

  // The element is created lazily so imports stay safe in non-browser tests.
  ensureAudio(): HTMLAudioElement {
    if (this.audio != null) return this.audio;
    if (typeof document === 'undefined') {
      throw new Error('player requires a browser document');
    }
    const element = document.createElement('audio');
    element.dataset.testid = 'audio';
    element.preload = 'metadata';
    element.setAttribute('data-testid', 'audio');
    document.body.appendChild(element);
    this.audio = element;
    this.attachListeners();
    this.bindPageLifecycle();
    return element;
  }

  getAudioForInspection(): HTMLAudioElement | null {
    return this.audio;
  }

  // The account the controller currently persists snapshots for.
  boundAccountId(): string | null {
    return this.accountId;
  }

  private attachListeners(): void {
    const audio = this.ensureAudio();

    // Playing state comes from the playing event, which fires when audio is
    // actually being produced, not from the play() call itself.
    audio.addEventListener('playing', () => {
      playerStore.setState({ status: 'playing', error: null });
      this.syncMediaSession(true);
      // Resumed playback is a delivery opportunity for pending reports.
      void this.reports.flush();
    });
    audio.addEventListener('waiting', () => {
      const { status } = playerStore.getState();
      if (status === 'playing' || status === 'buffering') {
        playerStore.setState({ status: 'buffering' });
      }
    });
    audio.addEventListener('pause', () => {
      const { status } = playerStore.getState();
      if (status !== 'error' && status !== 'idle' && status !== 'loading') {
        playerStore.setState({ status: 'paused' });
      }
      this.syncMediaSession(false);
      this.persistSnapshot();
    });
    audio.addEventListener('seeking', () => {
      // A seek must not bridge its jump as listening time, even when the
      // jump is small enough to look like an ordinary delta. The seeking
      // state gates accumulation because a timeupdate can land between
      // the seeking and seeked events.
      this.seekingInFlight = true;
    });
    audio.addEventListener('seeked', () => {
      this.seekingInFlight = false;
      if (this.occurrence != null) {
        this.occurrence = markSeeked(this.occurrence, Math.round(audio.currentTime * 1000));
      }
    });
    audio.addEventListener('timeupdate', () => {
      playerStore.setState({ positionMs: Math.round(audio.currentTime * 1000) });
      this.maybePersistProgress();
      this.recordListeningProgress(Math.round(audio.currentTime * 1000));
    });
    audio.addEventListener('durationchange', () => {
      playerStore.setState({ durationMs: Math.round(audio.duration * 1000) || 0 });
    });
    audio.addEventListener('loadedmetadata', () => {
      // Restored sessions resume at the saved position once the element can
      // accept seeks.
      if (this.pendingSeekMs != null && Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(this.pendingSeekMs / 1000, audio.duration);
        this.pendingSeekMs = null;
        playerStore.setState({ positionMs: Math.round(audio.currentTime * 1000) });
      }
      playerStore.setState({ durationMs: Math.round(audio.duration * 1000) || 0 });
    });
    audio.addEventListener('ended', () => {
      this.handleEnded();
    });
    audio.addEventListener('error', () => {
      if (!audio.getAttribute('src')) return;
      playerStore.setState({
        status: 'error',
        error: 'Playback failed. The track may be unavailable or the connection interrupted.',
      });
    });
    audio.addEventListener('volumechange', () => {
      playerStore.setState({ volume: audio.volume, muted: audio.muted });
      this.persistSnapshot();
    });
  }

  private bindPageLifecycle(): void {
    if (this.boundUnload || typeof window === 'undefined') return;
    this.boundUnload = true;
    const save = () => this.persistSnapshot(true);
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        save();
        void this.reports.flush();
      }
    });
  }

  // Listening occurrence accounting -----------------------------------------

  // Starts a fresh occurrence for the newly loaded entry. The previous
  // occurrence stays queued for delivery when it qualified; otherwise it is
  // simply dropped.
  private beginOccurrence(entry: QueueEntry): void {
    this.occurrence = createOccurrence(newOccurrenceId(), entry.track.id, entry.track.durationMs);
  }

  private recordListeningProgress(positionMs: number): void {
    const occurrence = this.occurrence;
    if (occurrence == null) return;
    // Accumulation requires audio that is actually producing sound and no
    // seek in flight: the seeking gate covers the ordering where a
    // timeupdate lands between the seeking and seeked events.
    const playing = playerStore.getState().status === 'playing' && !this.seekingInFlight;
    const result = applyPositionSample(occurrence, positionMs, playing);
    this.occurrence = result.occurrence;
    if (qualifies(this.occurrence)) {
      const delivery = markReported(this.occurrence);
      this.occurrence = delivery;
      this.reports.enqueue({
        occurrenceId: delivery.occurrenceId,
        trackId: delivery.trackId,
        accountId: this.accountId ?? '',
        listenedMs: Math.round(delivery.accumulatedMs),
      });
      void this.reports.flush();
    }
  }

  // Sends one queued report and classifies the outcome. Rejections (other
  // 4xx) can never succeed on retry, a lost session ends the delivery, and
  // rate limiting or engine and network failures stay retryable with
  // bounded backoff in the queue. Reports whose originating account no
  // longer matches the bound identity are dropped here and refused by the
  // server anyway, which keeps the session identity authoritative.
  private async sendReport(report: {
    occurrenceId: string;
    trackId: string;
    accountId: string;
    listenedMs: number;
  }): Promise<ReportOutcome> {
    if (this.accountId == null || report.accountId !== this.accountId) return 'rejected';
    try {
      const { response } = await recordPlaybackEvent({
        body: {
          accountId: report.accountId,
          occurrenceId: report.occurrenceId,
          trackId: report.trackId,
          listenedMs: report.listenedMs,
        },
      });
      const status = response?.status ?? 0;
      if (status === 200 || status === 201) return 'accepted';
      if (status === 429) return 'retry';
      if (status >= 400 && status < 500) return 'rejected';
      return 'retry';
    } catch {
      return 'retry';
    }
  }

  private clearOccurrenceTracking(): void {
    this.occurrence = null;
    this.seekingInFlight = false;
    this.reports.reset();
  }

  private setQueueState(nextQueue: ReturnType<typeof playerStore.getState>['queue']): void {
    playerStore.setState({ queue: nextQueue });
    this.persistSnapshot();
  }

  private load(entry: QueueEntry, options: { autoplay: boolean; resumeMs?: number }): void {
    const audio = this.ensureAudio();
    const generation = ++this.loadGeneration;
    this.loadedUid = entry.uid;
    this.beginOccurrence(entry);
    this.pendingSeekMs = options.resumeMs ?? null;
    playerStore.setState({
      status: options.autoplay ? 'loading' : 'paused',
      positionMs: options.resumeMs ?? 0,
      durationMs: entry.track.durationMs,
      error: null,
    });
    audio.src = trackMediaUrl(entry.track.id);
    audio.load();
    if (options.autoplay) {
      void audio.play().catch(() => {
        // Autoplay was refused or the source failed. A newer load or a reset
        // has already moved the player on; do not clobber its state.
        if (generation !== this.loadGeneration) return;
        playerStore.setState({ status: 'paused' });
      });
    }
    this.syncMediaSession(options.autoplay);
    this.persistSnapshot(true);
  }

  private handleEnded(): void {
    const { queue } = playerStore.getState();
    const result = advanceAfterCompletion(queue);
    playerStore.setState({ queue: result.state, positionMs: 0 });
    if (result.finished) {
      playerStore.setState({ status: 'idle' });
      this.clearAudioSource();
      this.syncMediaSession(false);
      this.persistSnapshot(true);
      return;
    }
    const entry = currentEntry(result.state);
    if (entry != null) {
      this.load(entry, { autoplay: true });
    }
  }

  private clearAudioSource(): void {
    const audio = this.audio;
    if (audio == null) return;
    // Invalidate pending play() outcomes: nothing that resolves afterwards
    // may resurrect state for a cleared or replaced queue.
    this.loadGeneration += 1;
    audio.removeAttribute('src');
    audio.load();
    this.loadedUid = null;
    playerStore.setState({ positionMs: 0, durationMs: 0 });
  }

  private playCurrent(): void {
    const entry = currentEntry(playerStore.getState().queue);
    if (entry == null) return;
    const audio = this.ensureAudio();
    if (this.loadedUid !== entry.uid) {
      this.load(entry, { autoplay: true });
      return;
    }
    const generation = this.loadGeneration;
    void audio.play().catch(() => {
      if (generation !== this.loadGeneration) return;
      playerStore.setState({ status: 'paused', error: 'Playback could not start. Try again.' });
    });
  }

  // Queue actions -----------------------------------------------------------

  playTrackList(tracks: TrackMeta[], startIndex = 0): void {
    const { queue } = playerStore.getState();
    const next = playTracks(queue, tracks, startIndex);
    if (next.entries.length === 0) {
      this.clearQueue();
      return;
    }
    playerStore.setState({ queue: next });
    const entry = currentEntry(next);
    if (entry != null) {
      this.load(entry, { autoplay: true });
    }
  }

  jumpToEntry(uid: string): void {
    const { queue } = playerStore.getState();
    const next = playEntry(queue, uid);
    playerStore.setState({ queue: next });
    const entry = currentEntry(next);
    if (entry != null) {
      this.load(entry, { autoplay: true });
    }
  }

  queueTrackNext(track: TrackMeta): void {
    this.setQueueState(playNext(playerStore.getState().queue, track));
  }

  queueTrackLast(track: TrackMeta): void {
    this.setQueueState(addLast(playerStore.getState().queue, track));
  }

  removeQueueEntry(uid: string): void {
    const { queue } = playerStore.getState();
    const removingCurrent = queue.currentUid === uid;
    const next = removeEntry(queue, uid);
    playerStore.setState({ queue: next });
    if (removingCurrent) {
      this.clearAudioSource();
      playerStore.setState({ status: 'idle' });
      this.syncMediaSession(false);
    }
    this.persistSnapshot();
  }

  moveQueueEntry(uid: string, direction: 'up' | 'down'): void {
    this.setQueueState(moveEntry(playerStore.getState().queue, uid, direction));
  }

  clearQueue(): void {
    const next = clearQueue(playerStore.getState().queue);
    playerStore.setState({ queue: next, status: 'idle', positionMs: 0, durationMs: 0, error: null });
    this.clearAudioSource();
    this.syncMediaSession(false);
    this.persistSnapshot(true);
  }

  toggleShuffle(): void {
    this.setQueueState(toggleShuffle(playerStore.getState().queue));
  }

  cycleRepeat(): void {
    this.setQueueState(cycleRepeat(playerStore.getState().queue));
  }

  // Transport ---------------------------------------------------------------

  togglePlayPause(): void {
    const { status, queue } = playerStore.getState();
    if (queue.entries.length === 0) return;
    if (status === 'error') {
      this.retry();
      return;
    }
    if (status === 'playing') {
      this.ensureAudio().pause();
      return;
    }
    this.playCurrent();
  }

  next(): void {
    const { queue } = playerStore.getState();
    if (queue.entries.length === 0) return;
    const next = skipNext(queue);
    if (next === queue) return;
    playerStore.setState({ queue: next });
    const entry = currentEntry(next);
    if (entry != null) {
      this.load(entry, { autoplay: true });
    }
  }

  previous(): void {
    const { queue, positionMs } = playerStore.getState();
    if (queue.entries.length === 0) return;
    const next = skipPrevious(queue, positionMs);
    playerStore.setState({ queue: next });
    const entry = currentEntry(next);
    if (entry == null) return;
    if (entry.uid === this.loadedUid) {
      // Replay of the current entry, or a boundary hold.
      this.ensureAudio().currentTime = 0;
      playerStore.setState({ positionMs: 0 });
      if (playerStore.getState().status !== 'playing') this.playCurrent();
      return;
    }
    this.load(entry, { autoplay: true });
  }

  seekMs(ms: number): void {
    const audio = this.audio;
    if (audio == null || !audio.getAttribute('src')) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration * 1000 : ms;
    const bounded = Math.min(Math.max(ms, 0), duration);
    audio.currentTime = bounded / 1000;
    playerStore.setState({ positionMs: Math.round(bounded) });
    this.persistSnapshot();
  }

  nudgeSeconds(seconds: number): void {
    const { positionMs } = playerStore.getState();
    this.seekMs(positionMs + seconds * 1000);
  }

  setVolume(volume: number): void {
    const audio = this.ensureAudio();
    audio.volume = Math.min(Math.max(volume, 0), 1);
    if (audio.volume > 0 && audio.muted) {
      audio.muted = false;
    }
  }

  toggleMute(): void {
    const audio = this.ensureAudio();
    audio.muted = !audio.muted;
  }

  retry(): void {
    const entry = currentEntry(playerStore.getState().queue);
    if (entry == null) return;
    const { positionMs } = playerStore.getState();
    this.load(entry, { autoplay: true, resumeMs: positionMs });
  }

  // Session lifecycle -------------------------------------------------------

  // Restores the device-local snapshot for the account. Playback stays
  // stopped: the listener explicitly starts it.
  restoreForAccount(accountId: string): void {
    this.accountId = accountId;
    const snapshot = loadSnapshot(accountId);
    if (snapshot == null) {
      this.resetUiState();
      return;
    }
    const entry = snapshot.entries.find((candidate) => candidate.uid === snapshot.currentUid) ?? snapshot.entries[0];
    playerStore.setState({
      queue: {
        entries: snapshot.entries,
        order: snapshot.order,
        naturalOrder: snapshot.naturalOrder,
        currentUid: entry?.uid ?? null,
        repeat: snapshot.repeat,
        shuffle: snapshot.shuffle,
      },
      volume: snapshot.volume,
      muted: snapshot.muted,
    });
    const audio = this.ensureAudio();
    audio.volume = snapshot.volume;
    audio.muted = snapshot.muted;
    if (entry != null) {
      this.load(entry, { autoplay: false, resumeMs: snapshot.positionMs });
    }
  }

  // Stops playback and wipes account-scoped client state on logout or an
  // account switch. The snapshot for the outgoing account is removed so the
  // next sign-in starts clean. Undelivered play reports are dropped with the
  // account so one listener's listening can never be reported for another.
  resetForAccountChange(outgoingAccountId: string | null): void {
    if (this.audio != null) {
      this.audio.pause();
    }
    this.clearAudioSource();
    this.clearOccurrenceTracking();
    if (outgoingAccountId != null) {
      clearSnapshot(outgoingAccountId);
    }
    this.accountId = null;
    this.resetUiState();
    this.syncMediaSession(false);
  }

  // An expired session stops playback but keeps the queue visible until the
  // listener signs back in with the same account.
  handleSessionLost(): void {
    if (this.audio != null && !this.audio.paused) {
      this.audio.pause();
    }
    playerStore.setState({ status: 'paused' });
  }

  private resetUiState(): void {
    playerStore.setState(initialPlayerState);
  }

  // Persistence -------------------------------------------------------------

  private snapshot(): PlayerSnapshot | null {
    if (this.accountId == null) return null;
    const { queue, positionMs, volume, muted } = playerStore.getState();
    if (queue.entries.length === 0) return null;
    return {
      version: 1,
      accountId: this.accountId,
      entries: queue.entries,
      order: queue.order,
      naturalOrder: queue.naturalOrder,
      currentUid: queue.currentUid,
      repeat: queue.repeat,
      shuffle: queue.shuffle,
      positionMs,
      volume,
      muted,
      savedAt: new Date().toISOString(),
    };
  }

  persistSnapshot(force = false): void {
    if (this.accountId == null) return;
    const now = Date.now();
    if (!force && now - this.lastSaveAt < SAVE_INTERVAL_MS) return;
    this.lastSaveAt = now;
    const snapshot = this.snapshot();
    if (snapshot == null) {
      clearSnapshot(this.accountId);
      return;
    }
    saveSnapshot(this.accountId, snapshot);
  }

  private maybePersistProgress(): void {
    this.persistSnapshot();
  }

  // Media Session -----------------------------------------------------------

  private syncMediaSession(playing: boolean): void {
    const { queue } = playerStore.getState();
    const entry = currentEntry(queue);
    const albumId = entry?.track.albumId;
    syncMediaSession(
      entry,
      albumId != null ? artworkUrl(albumId, 300) : null,
      playing,
      {
        play: () => this.togglePlayPause(),
        pause: () => this.ensureAudio().pause(),
        previous: () => this.previous(),
        next: () => this.next(),
        stop: () => this.clearQueue(),
        seekTo: (ms) => this.seekMs(ms),
        seekBy: (deltaMs) => this.nudgeSeconds(deltaMs / 1000),
      },
    );
  }

  notifyPositionForMediaSession(): void {
    const { durationMs, positionMs } = playerStore.getState();
    syncMediaSessionPosition(durationMs / 1000, positionMs / 1000);
  }
}

export const player = new PlayerController();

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
  needsDelivery,
  qualifies,
  type OccurrenceState,
} from './playAccumulator';

const SAVE_INTERVAL_MS = 5000;
const REPORT_RETRY_MS = 5000;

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
  // The listening occurrence being accumulated, and occurrences that
  // qualified but have no confirmed report yet. Outgoing occurrences
  // survive track changes until delivered; an account switch drops them so
  // one listener's play can never be reported under another account.
  private occurrence: OccurrenceState | null = null;
  private outgoing: OccurrenceState[] = [];
  private flushing = false;
  private retryTimer: number | null = null;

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
      void this.flushOutgoing();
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
    audio.addEventListener('seeked', () => {
      // A seek must not bridge its jump as listening time, even when the
      // jump is small enough to look like an ordinary delta.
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
        void this.flushOutgoing();
      }
    });
  }

  // Listening occurrence accounting -----------------------------------------

  // Starts a fresh occurrence for the newly loaded entry. The previous
  // occurrence stays pending delivery when it qualified; otherwise it is
  // simply dropped.
  private beginOccurrence(entry: QueueEntry): void {
    this.occurrence = createOccurrence(newOccurrenceId(), entry.track.id, entry.track.durationMs);
  }

  private recordListeningProgress(positionMs: number): void {
    const occurrence = this.occurrence;
    if (occurrence == null) return;
    const playing = playerStore.getState().status === 'playing';
    const result = applyPositionSample(occurrence, positionMs, playing);
    this.occurrence = result.occurrence;
    if (qualifies(this.occurrence)) {
      const delivery = markReported(this.occurrence);
      this.occurrence = delivery;
      this.outgoing.push(delivery);
      void this.flushOutgoing();
    }
  }

  // Reports qualified occurrences. Reported occurrences are marked before
  // the request resolves so a later position sample cannot start a second
  // report for the same occurrence while the first is in flight; the server
  // deduplicates by occurrence identifier regardless.
  private async flushOutgoing(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.outgoing.length > 0) {
        const outcome = await this.reportOccurrence(this.outgoing[0]);
        if (outcome !== 'transient') {
          this.outgoing.shift();
        } else {
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
    if (this.outgoing.length > 0) {
      this.scheduleOutgoingRetry();
    }
  }

  private scheduleOutgoingRetry(): void {
    if (this.retryTimer != null || typeof window === 'undefined') return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.flushOutgoing();
    }, REPORT_RETRY_MS);
  }

  // Returns whether the report settled. Rejections (4xx) are permanent: a
  // rejected threshold or vanished track can never succeed on retry, and a
  // lost session ends this occurrence's delivery. Network and engine
  // failures stay transient so the report retries.
  private async reportOccurrence(occurrence: OccurrenceState): Promise<'settled' | 'transient'> {
    if (this.accountId == null) return 'settled';
    try {
      const { response } = await recordPlaybackEvent({
        body: {
          occurrenceId: occurrence.occurrenceId,
          trackId: occurrence.trackId,
          listenedMs: Math.round(occurrence.accumulatedMs),
        },
      });
      const status = response?.status ?? 0;
      if (status === 200 || status === 201) return 'settled';
      if (status >= 400 && status < 500) return 'settled';
      return 'transient';
    } catch {
      return 'transient';
    }
  }

  private clearOccurrenceTracking(): void {
    this.occurrence = null;
    this.outgoing = [];
    if (this.retryTimer != null && typeof window !== 'undefined') {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // True while at least one qualified occurrence has no confirmed report.
  pendingReportsForInspection(): number {
    let pending = this.outgoing.length;
    if (this.occurrence != null && needsDelivery(this.occurrence) && !this.outgoing.includes(this.occurrence)) {
      pending += 1;
    }
    return pending;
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

// The single native audio controller. One HTMLAudioElement is created once
// and survives every route change; views reflect its state through the
// player store instead of building independent players.
//
// A second, detached audio element may buffer exactly one likely next queue
// entry so advancing to it starts without a new download. The preloader is
// never a player: it is never played, has no listeners of its own and is
// bound as the active element only at promotion.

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
  type QueueState,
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
import { getTrackMediaInfo, recordPlaybackEvent } from '../api';
import {
  applyPositionSample,
  createOccurrence,
  markReported,
  markSeeked,
  qualifies,
  type OccurrenceState,
} from './playAccumulator';
import { ReportQueue, type ReportOutcome } from './reportQueue';
import { browserReducedData, supportedSourceFormats } from './capabilities';
import { readQualityPreference, saveQualityPreference, type QualityMode } from './quality';
import {
  bindCandidate,
  bindingValid,
  carryPlaybackElementState,
  preloadCandidateUid,
  preloadSuppressed,
  type PreloadBinding,
  type PreloadContext,
} from './preload';
import { resolveSeekTarget, type SeekableRange } from './seek';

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

interface LoadOptions {
  autoplay: boolean;
  resumeMs?: number;
  // continue keeps the playing queue entry's listening occurrence across a
  // retry, a seek-backed recovery or a quality-driven source change, so
  // recovery never reports the same listen twice. Every new queue entry
  // starts a fresh occurrence.
  occurrence?: 'new' | 'continue';
}

class PlayerController {
  private audio: HTMLAudioElement | null = null;
  private audioControls: AbortController | null = null;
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
  // One-track preloader: a detached, never-played element buffering the
  // likely next entry. The buffer is bound to the exact decision context
  // (entry, quality mode, capability hint, account), so a changed context
  // cancels it instead of promoting a stale decision.
  private preloadEl: HTMLAudioElement | null = null;
  private preloadBinding: PreloadBinding | null = null;
  private preloadProbe: AbortController | null = null;

  // The element is created lazily so imports stay safe in non-browser tests.
  ensureAudio(): HTMLAudioElement {
    if (this.audio != null) return this.audio;
    if (typeof document === 'undefined') {
      throw new Error('player requires a browser document');
    }
    const element = document.createElement('audio');
    element.preload = 'metadata';
    element.setAttribute('data-testid', 'audio');
    document.body.appendChild(element);
    this.audio = element;
    this.bindAudio(element);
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

  // Event handlers capture the element they are bound to and are removed
  // together with it, so a retired element can never write state again.
  private bindAudio(element: HTMLAudioElement): void {
    const controls = new AbortController();
    this.audioControls = controls;
    const signal = controls.signal;

    // Playing state comes from the playing event, which fires when audio is
    // actually being produced, not from the play() call itself.
    element.addEventListener('playing', () => {
      playerStore.setState({ status: 'playing', error: null });
      this.syncMediaSession(true);
      // Resumed playback is a delivery opportunity for pending reports.
      void this.reports.flush();
    }, { signal });
    element.addEventListener('waiting', () => {
      const { status } = playerStore.getState();
      if (status === 'playing' || status === 'buffering') {
        playerStore.setState({ status: 'buffering' });
      }
    }, { signal });
    element.addEventListener('pause', () => {
      const { status } = playerStore.getState();
      if (status !== 'error' && status !== 'idle' && status !== 'loading') {
        playerStore.setState({ status: 'paused' });
      }
      this.syncMediaSession(false);
      this.persistSnapshot();
    }, { signal });
    element.addEventListener('seeking', () => {
      // A seek must not bridge its jump as listening time, even when the
      // jump is small enough to look like an ordinary delta. The seeking
      // state gates accumulation because a timeupdate can land between
      // the seeking and seeked events.
      this.seekingInFlight = true;
    }, { signal });
    element.addEventListener('seeked', () => {
      this.seekingInFlight = false;
      if (this.occurrence != null) {
        this.occurrence = markSeeked(this.occurrence, Math.round(element.currentTime * 1000));
      }
    }, { signal });
    element.addEventListener('timeupdate', () => {
      playerStore.setState({ positionMs: Math.round(element.currentTime * 1000) });
      this.maybePersistProgress();
      this.recordListeningProgress(Math.round(element.currentTime * 1000));
    }, { signal });
    element.addEventListener('durationchange', () => {
      if (Number.isFinite(element.duration)) playerStore.setState({ durationMs: Math.round(element.duration * 1000) });
    }, { signal });
    element.addEventListener('loadedmetadata', () => {
      // Restored sessions resume at the saved position once the element can
      // actually reach it.
      this.applyPendingSeek(element);
      if (Number.isFinite(element.duration)) playerStore.setState({ durationMs: Math.round(element.duration * 1000) });
    }, { signal });
    element.addEventListener('progress', () => {
      // A resume position beyond a stream's current seekable range (a cold
      // converted stream) applies as soon as the element can reach it.
      this.applyPendingSeek(element);
    }, { signal });
    element.addEventListener('ended', () => {
      this.handleEnded();
    }, { signal });
    element.addEventListener('error', () => {
      if (!element.getAttribute('src')) return;
      // Stable code, not prose: the error surface translates it so a
      // language change also updates a persisted error message.
      playerStore.setState({ status: 'error', error: 'playbackFailedDetail' });
    }, { signal });
    element.addEventListener('volumechange', () => {
      playerStore.setState({ volume: element.volume, muted: element.muted });
      this.persistSnapshot();
    }, { signal });
  }

  // Detaches every listener from the active element before it is retired.
  private unbindActiveAudio(): void {
    this.audioControls?.abort();
    this.audioControls = null;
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

  private setQueueState(nextQueue: QueueState): void {
    playerStore.setState({ queue: nextQueue });
    this.persistSnapshot();
  }

  private load(entry: QueueEntry, options: LoadOptions): void {
    // A preloaded buffer is promoted only when its decision context still
    // matches the current one, so the queued bytes are the bytes that play
    // under the rules they were buffered for.
    if (this.preloadEl != null && this.preloadBinding != null) {
      const { quality } = playerStore.getState();
      if (bindingValid(this.preloadBinding, this.preloadContext(quality), entry.uid)) {
        this.promotePreload(entry, options);
        return;
      }
      this.cancelPreload();
    }
    const audio = this.ensureAudio();
    const generation = ++this.loadGeneration;
    this.loadedUid = entry.uid;
    this.beginOrContinueOccurrence(entry, options, options.resumeMs ?? 0);
    this.pendingSeekMs = options.resumeMs ?? null;
    playerStore.setState({
      status: options.autoplay ? 'loading' : 'paused',
      positionMs: options.resumeMs ?? 0,
      durationMs: entry.track.durationMs,
      error: null,
    });
    audio.src = this.mediaUrlFor(entry.track.id);
    audio.load();
    if (options.autoplay) {
      void audio.play().catch(() => {
        this.settlePlayRejection(generation);
      });
    }
    this.syncMediaSession(options.autoplay);
    this.persistSnapshot(true);
    this.syncPreload();
  }

  private beginOrContinueOccurrence(entry: QueueEntry, options: LoadOptions, resumeMs: number): void {
    if (options.occurrence === 'continue' && this.occurrence != null) {
      // The same queue entry keeps its occurrence: the position jump of a
      // retry, recovery or source change must not bridge as listening time.
      this.occurrence = markSeeked(this.occurrence, resumeMs);
      return;
    }
    this.beginOccurrence(entry);
  }

  // The media URL for one track carries the device quality mode and this
  // browser's capability hint. Both come from validated device state; the
  // server still authorizes track and quality per request.
  private mediaUrlFor(trackId: string): string {
    const { quality } = playerStore.getState();
    return trackMediaUrl(trackId, quality, supportedSourceFormats());
  }

  // Preloading ----------------------------------------------------------------

  // The decision context a preload buffer is bound to: entry, quality mode,
  // capability hint, account and the browser reduced-data request.
  private preloadContext(quality: QualityMode): PreloadContext {
    return {
      quality,
      accept: supportedSourceFormats(),
      accountId: this.accountId,
      saveData: browserReducedData(),
    };
  }

  // Selective one-track preloading. Reduced-data signals, a signed-out
  // session and converted deliveries all suppress it: preloads never start
  // live conversions. A superseded candidate or a changed decision context
  // cancels the pending probe and any buffered element.
  private syncPreload(): void {
    const state = playerStore.getState();
    const context = this.preloadContext(state.quality);
    const candidateUid = preloadCandidateUid(state.queue);
    if (candidateUid == null || preloadSuppressed(context)) {
      this.cancelPreload();
      return;
    }
    if (this.preloadBinding != null && bindingValid(this.preloadBinding, context, candidateUid)) {
      return;
    }
    this.cancelPreload();

    const candidate = state.queue.entries.find((entry) => entry.uid === candidateUid);
    if (candidate == null) return;

    const probe = new AbortController();
    this.preloadProbe = probe;
    void this.probeAndBuffer(candidate, context, probe.signal);
  }

  private async probeAndBuffer(candidate: QueueEntry, context: PreloadContext, signal: AbortSignal): Promise<void> {
    // The delivery decision is authoritative and starts no conversion; a
    // converted next track would burn the conversion budget for nothing.
    let direct = false;
    try {
      const { data, error } = await getTrackMediaInfo({
        path: { id: candidate.track.id },
        query: { quality: context.quality, ...(context.accept.length > 0 ? { accept: context.accept } : {}) },
        signal,
      });
      direct = error == null && data?.delivery === 'direct';
    } catch {
      direct = false;
    }
    if (signal.aborted || !direct) return;
    if (typeof document === 'undefined') return;

    const element = document.createElement('audio');
    element.preload = 'auto';
    element.setAttribute('data-testid', 'audio-preload');
    element.src = trackMediaUrl(candidate.track.id, context.quality, context.accept);
    this.preloadEl = element;
    this.preloadBinding = bindCandidate(candidate.uid, context);
  }

  private cancelPreload(): void {
    this.preloadProbe?.abort();
    this.preloadProbe = null;
    const element = this.preloadEl;
    this.preloadEl = null;
    this.preloadBinding = null;
    if (element != null) {
      element.removeAttribute('src');
      element.load();
    }
  }

  // Promotes the buffered element to the active player. The outgoing element
  // is unbound first, so its final events cannot write state; the listener's
  // output state moves onto the promoted element before playback, and the
  // buffer is only used when its decision context still matches.
  private promotePreload(entry: QueueEntry, options: LoadOptions): void {
    const preloaded = this.preloadEl as HTMLAudioElement;
    this.preloadEl = null;
    this.preloadBinding = null;

    const outgoing = this.audio;
    this.unbindActiveAudio();
    const { volume, muted } = playerStore.getState();
    carryPlaybackElementState(preloaded, outgoing, volume, muted);
    if (outgoing != null) {
      outgoing.pause();
      outgoing.removeAttribute('src');
      outgoing.load();
      outgoing.removeAttribute('data-testid');
      outgoing.remove();
    }

    const generation = ++this.loadGeneration;
    this.audio = preloaded;
    preloaded.setAttribute('data-testid', 'audio');
    document.body.appendChild(preloaded);
    this.bindAudio(preloaded);

    this.loadedUid = entry.uid;
    this.beginOrContinueOccurrence(entry, options, options.resumeMs ?? 0);
    this.pendingSeekMs = options.resumeMs ?? null;
    playerStore.setState({
      status: options.autoplay ? 'loading' : 'paused',
      positionMs: options.resumeMs ?? 0,
      durationMs: entry.track.durationMs,
      error: null,
    });
    if (options.autoplay) {
      void preloaded.play().catch(() => {
        if (generation !== this.loadGeneration) return;
        playerStore.setState({ status: 'paused' });
      });
    }
    this.syncMediaSession(options.autoplay);
    this.persistSnapshot(true);
    this.syncPreload();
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
      this.syncPreload();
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
      this.settlePlayRejection(generation, 'playbackStartFailed');
    });
  }

  // A rejected play() call races the media error event. The error surface,
  // including the busy outcome and its retry control, wins over the paused
  // fallback so a failed start never looks recoverable by unpausing.
  private settlePlayRejection(generation: number, message?: string): void {
    if (generation !== this.loadGeneration) return;
    const { status } = playerStore.getState();
    if (status === 'error' || status === 'playing' || status === 'buffering') return;
    playerStore.setState(message != null ? { status: 'paused', error: message } : { status: 'paused' });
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
    this.syncPreload();
  }

  queueTrackLast(track: TrackMeta): void {
    this.setQueueState(addLast(playerStore.getState().queue, track));
    this.syncPreload();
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
    this.syncPreload();
  }

  moveQueueEntry(uid: string, direction: 'up' | 'down'): void {
    this.setQueueState(moveEntry(playerStore.getState().queue, uid, direction));
    this.syncPreload();
  }

  clearQueue(): void {
    const next = clearQueue(playerStore.getState().queue);
    playerStore.setState({ queue: next, status: 'idle', positionMs: 0, durationMs: 0, error: null });
    this.clearAudioSource();
    this.syncMediaSession(false);
    this.persistSnapshot(true);
    this.syncPreload();
  }

  toggleShuffle(): void {
    this.setQueueState(toggleShuffle(playerStore.getState().queue));
    this.syncPreload();
  }

  cycleRepeat(): void {
    this.setQueueState(cycleRepeat(playerStore.getState().queue));
    this.syncPreload();
  }

  // Quality -----------------------------------------------------------------

  // Applies a new device quality mode. A loaded track reloads from the new
  // source at its current position while keeping its listening occurrence:
  // a source change is a seek boundary, not a new listen. Otherwise the
  // choice applies to the next load.
  setQuality(mode: QualityMode): void {
    saveQualityPreference(mode);
    const { queue, status, positionMs } = playerStore.getState();
    playerStore.setState({ quality: mode });

    const entry = currentEntry(queue);
    if (entry == null || this.loadedUid !== entry.uid) {
      this.syncPreload();
      return;
    }
    const wasPlaying = status === 'playing' || status === 'buffering' || status === 'loading';
    this.load(entry, { autoplay: wasPlaying, resumeMs: positionMs, occurrence: 'continue' });
    if (!wasPlaying) {
      playerStore.setState({ status: 'paused' });
    }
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
    this.syncPreload();
  }

  previous(): void {
    const { queue, positionMs } = playerStore.getState();
    if (queue.entries.length === 0) return;
    const next = skipPrevious(queue, positionMs);
    playerStore.setState({ queue: next });
    const entry = currentEntry(next);
    if (entry == null) {
      this.syncPreload();
      return;
    }
    if (entry.uid === this.loadedUid) {
      // Replay of the current entry, or a boundary hold.
      this.ensureAudio().currentTime = 0;
      playerStore.setState({ positionMs: 0 });
      if (playerStore.getState().status !== 'playing') this.playCurrent();
      this.syncPreload();
      return;
    }
    this.load(entry, { autoplay: true });
    this.syncPreload();
  }

  // Seeks resolve against the element's actual seekable ranges: a cold
  // converted stream cannot jump, a limited stream lands on the nearest
  // reachable boundary, and no seek ever publishes a position the element
  // did not reach.
  seekMs(ms: number): void {
    const audio = this.audio;
    if (audio == null || !audio.getAttribute('src')) return;
    const durationMs = Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : Number.POSITIVE_INFINITY;
    this.pendingSeekMs = null;
    const target = resolveSeekTarget(readSeekableRanges(audio), ms, durationMs);
    if (target == null) {
      // No reachable position approximates the request: publish the element's
      // actual position instead of claiming a jump.
      playerStore.setState({ positionMs: Math.round(audio.currentTime * 1000) });
      return;
    }
    audio.currentTime = target / 1000;
    playerStore.setState({ positionMs: Math.round(target) });
    this.persistSnapshot();
  }

  // Applies a pending resume position when the element can actually reach
  // it. Unreachable positions stay pending until the stream's seekable range
  // grows far enough; the media facts stay honest in the meantime.
  private applyPendingSeek(element: HTMLAudioElement): void {
    const pending = this.pendingSeekMs;
    if (pending == null) return;
    const durationMs = Number.isFinite(element.duration) ? Math.round(element.duration * 1000) : Number.POSITIVE_INFINITY;
    const requested = Math.min(pending, durationMs);
    const target = resolveSeekTarget(readSeekableRanges(element), requested, durationMs);
    if (target !== requested) return;
    element.currentTime = target / 1000;
    this.pendingSeekMs = null;
    playerStore.setState({ positionMs: Math.round(target) });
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
    this.load(entry, { autoplay: true, resumeMs: positionMs, occurrence: 'continue' });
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
    this.syncPreload();
  }

  // Stops playback and wipes account-scoped client state on logout or an
  // account switch. The snapshot for the outgoing account is removed so the
  // next sign-in starts clean. Undelivered play reports are dropped with the
  // account so one listener's listening can never be reported for another.
  resetForAccountChange(outgoingAccountId: string | null): void {
    this.cancelPreload();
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
  // listener signs back in with the same account. Buffered preload work
  // stops with the session as well.
  handleSessionLost(): void {
    this.cancelPreload();
    if (this.audio != null && !this.audio.paused) {
      this.audio.pause();
    }
    playerStore.setState({ status: 'paused' });
  }

  // Resets to a clean player state while keeping the listener's chosen
  // quality mode: the stored device choice wins when storage is available,
  // and the in-memory choice survives an unavailable store.
  private resetUiState(): void {
    const quality = readQualityPreference() ?? playerStore.getState().quality;
    playerStore.setState({ ...initialPlayerState, quality });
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

// The element's seekable ranges, as millisecond bounds for the pure seek
// resolver.
function readSeekableRanges(element: HTMLAudioElement): SeekableRange[] {
  const ranges: SeekableRange[] = [];
  for (let index = 0; index < element.seekable.length; index += 1) {
    ranges.push({
      startMs: Math.round(element.seekable.start(index) * 1000),
      endMs: Math.round(element.seekable.end(index) * 1000),
    });
  }
  return ranges;
}

export const player = new PlayerController();

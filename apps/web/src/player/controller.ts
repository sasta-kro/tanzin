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
  emptyQueue,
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
import { initialPlayerState, initialTabLinkState, playerStore, type TabLinkUiState } from './store';
import {
  clearSnapshot,
  loadSnapshot,
  saveSnapshot,
  type PlayerSnapshot,
} from './persistence';
import {
  browserLinkPrimitives,
  PROGRESS_INTERVAL_MS,
  TabPlaybackLink,
  type AudioTransfer,
  type LinkPrimitives,
  type LinkSelfStatus,
  type PeerPlaybackSummary,
  type SharedStateReason,
} from './tabLink';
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

// Shared positions drift by a heartbeat between linked tabs; smaller
// differences are noise and never move the audio element.
const SHARED_POSITION_TOLERANCE_MS = 1500;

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
  // Cross-tab coordination for the signed-in account. The link owns the
  // BroadcastChannel protocol and the audio-ownership lock; this controller
  // decides what shared state means for the single audio element.
  private link: TabPlaybackLink;
  private lastProgressPublishAt = 0;
  // Bumped on every load and on reset so asynchronous outcomes from a
  // superseded request (autoplay rejections, sign-out races) are recognized
  // as stale and dropped instead of clobbering newer playback state.
  private loadGeneration = 0;
  // Bumped whenever the account session restarts (restore, sign-out,
  // session loss), so queued audio actions captured under one identity are
  // dropped instead of acting for another account.
  private sessionEpoch = 0;
  // An audio-producing action waiting for a choice or a handoff. The
  // latest intent wins; a superseded session drops it.
  private pendingOwnedAction: { epoch: number; action: () => void } | null = null;
  // The audio was handed to another tab: the element's own pause event is
  // the handoff's echo, not a group mutation, and must not publish.
  private relinquishedAtHandoff = false;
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

  // Primitives are injectable so coordination tests can drive the link
  // without a real BroadcastChannel or Web Locks manager.
  constructor(primitives?: Partial<LinkPrimitives>) {
    this.link = new TabPlaybackLink(
      primitives != null ? { ...browserLinkPrimitives(), ...primitives } : browserLinkPrimitives(),
    );
  }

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

  // Test inspection: the listening occurrence currently being accumulated,
  // including one adopted from a linked handoff.
  occurrenceForInspection(): OccurrenceState | null {
    return this.occurrence;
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
      this.publishSharedState('state');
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
      this.onAudioPaused();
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
      // A quiet linked follower's idle element is not the position source:
      // its stale samples must not overwrite the mirrored shared position.
      if (this.link.canPublish() && !this.link.holdsAudio()) return;
      playerStore.setState({ positionMs: Math.round(element.currentTime * 1000) });
      this.maybePersistProgress();
      this.recordListeningProgress(Math.round(element.currentTime * 1000));
      this.maybePublishSharedProgress(Math.round(element.currentTime * 1000));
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
      // A tab that cannot produce audio does not keep the group's audio
      // ownership hostage: release it so another linked tab can take over.
      if (this.link.canPublish() && this.link.holdsAudio()) {
        this.link.releaseAudio();
        this.publishSharedState('state');
      }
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
    // Listening time accrues only on audio this tab is entitled to produce.
    // A quiet follower's idle element must never manufacture history.
    if (this.link.requiresAudioOwnership() && !this.link.holdsAudio()) return;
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
    this.publishSharedState('state');
  }

  private load(entry: QueueEntry, options: LoadOptions): void {
    // Linked tabs may only start audio while they own the audio lock. A
    // request that lost a handoff, or a superseded race, loads silently
    // instead of producing a second unpaused element in the group.
    if (options.autoplay && !this.autoplayAuthorized()) {
      options = { ...options, autoplay: false };
    }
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
    if (options.occurrence === 'continue' && this.occurrence != null && this.occurrence.trackId === entry.track.id) {
      // The same track keeps its occurrence across a retry, recovery,
      // source change or linked handoff: the position jump must not bridge
      // as listening time. A stale occurrence for another track starts
      // fresh instead of counting phantom history.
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
  // cancels the pending probe and any buffered element. A quiet linked
  // follower never advances the shared audio, so it keeps no buffer either.
  private syncPreload(): void {
    if (this.link.canPublish() && !this.link.holdsAudio()) {
      this.cancelPreload();
      return;
    }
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
      this.link.releaseAudio();
      this.syncMediaSession(false);
      this.persistSnapshot(true);
      this.publishSharedState('state');
      this.syncPreload();
      return;
    }
    const entry = currentEntry(result.state);
    if (entry != null) {
      this.load(entry, { autoplay: true });
      this.publishSharedState('state');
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
      // "continue" keeps a listening occurrence adopted from a linked
      // handoff alive across the load of the shared queue entry.
      this.load(entry, { autoplay: true, resumeMs: playerStore.getState().positionMs, occurrence: 'continue' });
      return;
    }
    if (audio.getAttribute('src')) {
      // A tab resuming after following or taking over the shared player
      // starts from the shared position, not from a stale element state.
      const sharedMs = playerStore.getState().positionMs;
      const elementMs = Math.round(audio.currentTime * 1000);
      if (Math.abs(sharedMs - elementMs) > SHARED_POSITION_TOLERANCE_MS) {
        this.seekMs(sharedMs, false);
      }
    }
    const generation = this.loadGeneration;
    void audio.play().catch(() => {
      this.settlePlayRejection(generation, 'playbackStartFailed');
    });
  }

  private autoplayAuthorized(): boolean {
    // No audio before the playback choice: while discovery is running or
    // the prompt is open, a load stays silent.
    if (this.link.mode() === 'unresolved' && this.link.isActive()) return false;
    return !this.link.requiresAudioOwnership() || this.link.holdsAudio();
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
    playerStore.setState({ queue: next, positionMs: 0 });
    this.publishSharedState('state');
    const entry = currentEntry(next);
    if (entry == null) return;
    if (this.steersRemoteAudio()) return;
    this.runWhenAudioOwned(() => this.load(entry, { autoplay: true }));
  }

  jumpToEntry(uid: string): void {
    const { queue } = playerStore.getState();
    const next = playEntry(queue, uid);
    playerStore.setState({ queue: next, positionMs: 0 });
    this.publishSharedState('state');
    const entry = currentEntry(next);
    if (entry == null) return;
    if (this.steersRemoteAudio()) return;
    this.runWhenAudioOwned(() => this.load(entry, { autoplay: true }));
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
      this.link.releaseAudio();
      playerStore.setState({ status: 'idle' });
      this.syncMediaSession(false);
    }
    this.persistSnapshot();
    this.publishSharedState('state');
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
    this.link.releaseAudio();
    this.syncMediaSession(false);
    this.persistSnapshot(true);
    this.publishSharedState('state');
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

  // Play and Pause for the current entry. The tab that owns the shared
  // audio pauses locally; a linked follower hearing the shared audio
  // elsewhere always runs the takeover, so pressing Play moves the audio
  // to this tab no matter what the mirrored status says.
  togglePlayPause(): void {
    const { status, queue, link } = playerStore.getState();
    if (queue.entries.length === 0) return;
    if (status === 'error') {
      this.retry();
      return;
    }
    if (status === 'playing' && !link.remoteAudio) {
      this.ensureAudio().pause();
      return;
    }
    this.runWhenAudioOwned(() => this.playCurrent());
  }

  next(): void {
    const { queue } = playerStore.getState();
    if (queue.entries.length === 0) return;
    const next = skipNext(queue);
    if (next === queue) return;
    playerStore.setState({ queue: next, positionMs: 0 });
    this.publishSharedState('state');
    const entry = currentEntry(next);
    if (entry != null && !this.steersRemoteAudio()) {
      this.runWhenAudioOwned(() => this.load(entry, { autoplay: true }));
    }
    this.syncPreload();
  }

  previous(): void {
    const { queue, positionMs } = playerStore.getState();
    if (queue.entries.length === 0) return;
    const next = skipPrevious(queue, positionMs);
    if (next === queue) {
      this.restartCurrentEntry();
      return;
    }
    playerStore.setState({ queue: next, positionMs: 0 });
    this.publishSharedState('state');
    const entry = currentEntry(next);
    if (entry != null && !this.steersRemoteAudio()) {
      this.runWhenAudioOwned(() => this.load(entry, { autoplay: true }));
    }
    this.syncPreload();
  }

  // Replay of the current entry from the top. In linked mode the restart
  // travels to whichever tab owns the audio.
  private restartCurrentEntry(): void {
    playerStore.setState({ positionMs: 0 });
    this.publishSharedState('seek');
    if (this.steersRemoteAudio()) return;
    this.runWhenAudioOwned(() => {
      const entry = currentEntry(playerStore.getState().queue);
      if (entry == null) return;
      if (entry.uid === this.loadedUid) {
        const audio = this.ensureAudio();
        audio.currentTime = 0;
        if (playerStore.getState().status !== 'playing') this.playCurrent();
      } else {
        this.load(entry, { autoplay: true });
      }
    });
    this.syncPreload();
  }

  // Seeks resolve against the element's actual seekable ranges: a cold
  // converted stream cannot jump, a limited stream lands on the nearest
  // reachable boundary, and no seek ever publishes a position the element
  // did not reach. A linked tab without the local element steers the
  // shared position instead.
  seekMs(ms: number, publish = true): void {
    if (this.steersRemoteAudio()) {
      this.steerSharedPosition(ms);
      return;
    }
    const audio = this.audio;
    if (audio == null || !audio.getAttribute('src')) {
      // Without a loaded element only a coordinated tab can meaningfully
      // move the shared position; an uncoordinated tab keeps the no-op.
      if (this.link.canPublish()) this.steerSharedPosition(ms);
      return;
    }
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
    if (publish) this.publishSharedState('seek');
  }

  // Moves the shared position without a local element: the store reflects
  // the intent and the message carries it to the tab that owns the audio.
  private steerSharedPosition(ms: number): void {
    const { durationMs } = playerStore.getState();
    const bounded = durationMs > 0 ? Math.min(Math.max(ms, 0), durationMs) : Math.max(ms, 0);
    playerStore.setState({ positionMs: bounded });
    this.publishSharedState('seek');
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
    this.runWhenAudioOwned(() => {
      this.load(entry, { autoplay: true, resumeMs: positionMs, occurrence: 'continue' });
    });
  }

  // Session lifecycle -------------------------------------------------------

  // Restores the device-local snapshot for the account. Playback stays
  // stopped: the listener explicitly starts it. Discovery for same-account
  // tabs starts here as well, so a fresh document learns whether another
  // tab is already open before anything plays.
  restoreForAccount(accountId: string): void {
    this.sessionEpoch += 1;
    this.pendingOwnedAction = null;
    this.relinquishedAtHandoff = false;
    this.accountId = accountId;
    const snapshot = loadSnapshot(accountId);
    if (snapshot == null) {
      this.resetUiState();
      this.beginLinkSession(accountId);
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
    this.beginLinkSession(accountId);
  }

  // Cross-tab coordination --------------------------------------------------

  // After a lost session rejoined the same account, coordination starts
  // again without re-reading the device snapshot. A live session is left
  // untouched.
  restartLinkSession(accountId: string): void {
    if (this.accountId !== accountId) return;
    if (this.link.isActive()) return;
    this.beginLinkSession(accountId);
  }

  private beginLinkSession(accountId: string): void {
    playerStore.setState({ link: initialTabLinkState() });
    this.lastProgressPublishAt = 0;
    this.link.start(accountId, {
      discoverySettled: (hasPeers) => this.handleLinkDiscovery(hasPeers),
      peersChanged: (peers) => this.handleLinkPeers(peers),
      selfStatus: (): LinkSelfStatus => this.linkSelfStatus(),
      sharedStateChanged: (snapshot, positionMs, fromTabId, reason, playing) =>
        this.applySharedState(snapshot, positionMs, fromTabId, reason, playing),
      audioRequested: (requestId) => this.handleAudioRequested(requestId),
      takeoverStopped: (transfer) => this.applyAudioTransfer(transfer),
      pageHidden: () => this.handlePageHidden(),
      pageShown: () => this.handlePageShown(),
    });
  }

  // Discovery settled. Without peers the tab keeps the shared player by
  // default and never prompts; peers mean the document must choose.
  private handleLinkDiscovery(hasPeers: boolean): void {
    if (!hasPeers) {
      this.link.chooseLinked();
      this.setLinkState({ mode: 'linked', prompt: false });
      // An audio intent that waited for discovery can run now: the tab is
      // alone, so nothing needs a handoff.
      this.runPendingOwnedAction();
      return;
    }
    this.setLinkState({ mode: 'unresolved', prompt: true });
  }

  // Peer presence changed. Only a linked peer that is actually producing
  // audio counts as remote audio: separate tabs play their own sound and
  // never steer the shared player or the follower's transport.
  private handleLinkPeers(peers: PeerPlaybackSummary[]): void {
    const previous = playerStore.getState().link.remoteAudio;
    const remoteAudio = !this.link.holdsAudio() && peers.some((peer) => peer.mode === 'linked' && peer.playing);
    this.setLinkState({ peers, remoteAudio });
    if (previous && !remoteAudio && !this.link.holdsAudio()) {
      // The shared audio stopped elsewhere (group stop, owner closed or
      // went stale): this follower settles on a paused resume point.
      this.mirrorRemoteStatus(false);
    }
  }

  private linkSelfStatus(): LinkSelfStatus {
    const { status, positionMs } = playerStore.getState();
    return {
      playing: status === 'playing' || status === 'buffering' || status === 'loading',
      positionMs,
      snapshot: this.snapshot(),
    };
  }

  private setLinkState(patch: Partial<TabLinkUiState>): void {
    const current = playerStore.getState().link;
    playerStore.setState({
      link: {
        ...current,
        ...patch,
        // The link's primitive availability rides along so the prompt can
        // state when peers are detectable but a safe handoff is impossible.
        active: this.link.discoveryAvailable(),
        safeHandoff: this.link.handoffAvailable(),
      },
    });
  }

  // The listener chose the shared player: adopt the linked group's freshest
  // state and announce this tab. Joining never starts audio, so any intent
  // that waited for the choice is dropped rather than fired.
  chooseSharedPlayback(): void {
    if (this.link.mode() !== 'unresolved') return;
    this.pendingOwnedAction = null;
    this.link.chooseLinked();
    const adopted = this.link.latestSharedSnapshot();
    if (adopted != null) {
      this.mirrorSharedSnapshot(adopted.snapshot, adopted.positionMs);
    }
    this.setLinkState({ mode: 'linked', prompt: false });
    // Joining mirrors the group's playing state: a peer already producing
    // audio shows as playing elsewhere, never as silence here.
    if (playerStore.getState().link.remoteAudio && !this.link.holdsAudio()) {
      this.mirrorRemoteStatus(true);
    }
    this.publishSharedState('state');
  }

  // The listener chose independent playback: this tab stops receiving and
  // publishing shared changes and keeps its own resume state out of the
  // device snapshot other tabs restore from. An audio intent that waited
  // for the choice belongs to this tab now, so it runs.
  chooseSeparatePlayback(): void {
    if (this.link.mode() !== 'unresolved') return;
    this.link.chooseSeparate();
    this.setLinkState({ mode: 'separate', prompt: false, remoteAudio: false });
    this.runPendingOwnedAction();
  }

  // True while a linked peer actively produces the shared audio: transport
  // gestures then steer that player instead of starting audio here.
  private steersRemoteAudio(): boolean {
    if (!this.link.canPublish() || this.link.holdsAudio()) return false;
    return playerStore.getState().link.remoteAudio;
  }

  // Runs an audio-producing action with linked ownership. A follower first
  // takes the audio over from the current owner; a timed-out or lost
  // takeover leaves the tab quiet with a retry path. While discovery runs
  // or the playback choice is pending the tab stays silent, so keyboard
  // shortcuts behind the dialog never start audio; the intent waits for
  // the choice and the latest one wins. A session change drops it, so a
  // queued action can never act for another account.
  private runWhenAudioOwned(action: () => void): void {
    const epoch = this.sessionEpoch;
    if (this.link.mode() === 'unresolved' && this.link.isActive()) {
      this.pendingOwnedAction = { epoch, action };
      return;
    }
    if (!this.link.requiresAudioOwnership() || this.link.holdsAudio()) {
      action();
      return;
    }
    this.setLinkState({ handoff: 'pending' });
    this.pendingOwnedAction = { epoch, action };
    void this.link.takeoverAudio().then((result) => {
      if (epoch !== this.sessionEpoch || this.link.mode() !== 'linked' || !this.link.isActive()) {
        this.setLinkState({ handoff: 'idle' });
        return;
      }
      if (!result.granted) {
        this.setLinkState({ handoff: 'failed' });
        const { status } = playerStore.getState();
        if (status === 'loading' || status === 'buffering') {
          playerStore.setState({ status: 'paused' });
        }
        return;
      }
      this.setLinkState({ handoff: 'idle' });
      const pending = this.pendingOwnedAction;
      this.pendingOwnedAction = null;
      if (pending != null && pending.epoch === epoch) pending.action();
    });
  }

  // Runs an intent that waited for the playback choice, unless the session
  // it belonged to is gone.
  private runPendingOwnedAction(): void {
    const pending = this.pendingOwnedAction;
    this.pendingOwnedAction = null;
    if (pending == null || pending.epoch !== this.sessionEpoch) return;
    pending.action();
  }

  // Publishing ---------------------------------------------------------------

  // Publishes shared player state. A "state" reason carries topology and
  // playing status with an informational position; a "seek" reason carries
  // an authoritative position the audio owner must apply.
  private publishSharedState(reason: 'state' | 'seek'): void {
    if (!this.link.canPublish()) return;
    const { positionMs, status } = playerStore.getState();
    const playing = status === 'playing' || status === 'buffering' || status === 'loading';
    this.link.publishMutation(this.snapshot(), positionMs, playing, reason);
  }

  private maybePublishSharedProgress(positionMs: number): void {
    if (!this.link.canPublish() || !this.link.holdsAudio()) return;
    const now = Date.now();
    if (now - this.lastProgressPublishAt < PROGRESS_INTERVAL_MS) return;
    this.lastProgressPublishAt = now;
    const { status } = playerStore.getState();
    const playing = status === 'playing' || status === 'buffering' || status === 'loading';
    this.link.publishProgress(positionMs, playing);
  }

  // Element-driven link bookkeeping -------------------------------------------

  // The element stopped producing audio. Only the tab that owned the shared
  // audio reacts: it releases ownership and the group learns the paused
  // position. A pause that is the echo of an explicit handoff is already
  // covered by the transfer, and a quiet follower's idle element is not
  // the audio source at all, so neither publishes.
  private onAudioPaused(): void {
    if (!this.link.canPublish()) return;
    if (this.relinquishedAtHandoff) {
      this.relinquishedAtHandoff = false;
      return;
    }
    if (!this.link.holdsAudio()) return;
    this.link.releaseAudio();
    this.publishSharedState('state');
  }

  // Shared state application --------------------------------------------------

  private applySharedState(
    snapshot: PlayerSnapshot | null,
    positionMs: number,
    _fromTabId: string,
    reason: SharedStateReason,
    playing: boolean,
  ): void {
    if (this.link.mode() !== 'linked') return;
    if (reason === 'progress') {
      if (this.link.holdsAudio()) return; // This tab is the position source.
      playerStore.setState({ positionMs });
      this.mirrorRemoteStatus(playing);
      return;
    }
    if (snapshot == null) {
      // The shared queue emptied elsewhere: mirror that everywhere.
      playerStore.setState({ queue: emptyQueue(), status: 'idle', positionMs: 0, durationMs: 0, error: null });
      if (this.link.holdsAudio()) {
        this.clearAudioSource();
        this.link.releaseAudio();
      }
      this.syncPreload();
      return;
    }
    if (this.link.holdsAudio()) {
      // The audio owner is the position and status source. A peer's
      // snapshot can change the queue, but its informational position
      // never yanks the live element, and only an explicit seek order
      // moves it. A late mutation from a former owner therefore cannot
      // reset this tab's playback.
      const ownPositionMs = playerStore.getState().positionMs;
      this.mirrorSharedSnapshot(snapshot, reason === 'seek' ? positionMs : ownPositionMs);
      this.adaptAudioToShared(snapshot, positionMs, reason, playing);
      return;
    }
    this.mirrorSharedSnapshot(snapshot, positionMs);
    this.mirrorRemoteStatus(playing);
    this.syncPreload();
  }

  private mirrorSharedSnapshot(snapshot: PlayerSnapshot, positionMs: number): void {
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
      positionMs,
      durationMs: entry?.track.durationMs ?? 0,
    });
  }

  private mirrorRemoteStatus(playing: boolean): void {
    const { status } = playerStore.getState();
    if (playing) {
      if (status !== 'playing') playerStore.setState({ status: 'playing' });
      return;
    }
    if (status === 'playing' || status === 'buffering' || status === 'loading') {
      playerStore.setState({ status: 'paused' });
    }
  }

  // The audio owner follows a shared change: a different current entry
  // loads at the published position, and an explicit seek order moves the
  // element. Informational positions never yank the live element back.
  private adaptAudioToShared(snapshot: PlayerSnapshot, positionMs: number, reason: SharedStateReason, playing: boolean): void {
    const entry = snapshot.entries.find((candidate) => candidate.uid === snapshot.currentUid) ?? snapshot.entries[0];
    if (entry == null) return;
    if (this.loadedUid !== entry.uid) {
      this.load(entry, { autoplay: playing, resumeMs: positionMs });
      return;
    }
    if (reason !== 'seek') return;
    const audio = this.audio;
    if (audio == null || !audio.getAttribute('src')) return;
    const elementMs = Math.round(audio.currentTime * 1000);
    if (Math.abs(positionMs - elementMs) > SHARED_POSITION_TOLERANCE_MS) {
      this.seekMs(positionMs, false);
    }
  }

  // Handoff -------------------------------------------------------------------

  // Another linked tab pressed Play: stop this tab's audio first, hand over
  // the listening occurrence at the exact stop position, then confirm. The
  // former owner is quiet before the new owner starts. The element's own
  // pause event afterwards is the handoff's echo and must not publish a
  // stale position over the new owner's state.
  private handleAudioRequested(requestId: string): void {
    const audio = this.audio;
    const positionMs = audio != null && Number.isFinite(audio.currentTime)
      ? Math.round(audio.currentTime * 1000)
      : playerStore.getState().positionMs;
    const occurrence = this.occurrence;
    this.occurrence = null;
    if (audio != null && !audio.paused) {
      audio.pause();
    }
    this.link.releaseAudio();
    this.relinquishedAtHandoff = true;
    this.link.respondAudioStopped(requestId, positionMs, occurrence, this.snapshot());
  }

  // The former owner confirmed its stop for this tab's takeover: mirror the
  // stop position and continue the same listening occurrence, so one linked
  // handoff never turns one listening occurrence into two qualified events.
  private applyAudioTransfer(transfer: AudioTransfer): void {
    if (this.link.mode() !== 'linked') return;
    if (transfer.snapshot != null) {
      this.mirrorSharedSnapshot(transfer.snapshot, transfer.positionMs);
    } else {
      playerStore.setState({ positionMs: transfer.positionMs });
    }
    const entry = currentEntry(playerStore.getState().queue);
    if (transfer.occurrence != null && entry != null && entry.track.id === transfer.occurrence.trackId) {
      this.occurrence = transfer.occurrence;
    }
  }

  // The page is hiding for navigation, close or the back-forward cache. No
  // handler is guaranteed to run afterwards, so the audio pauses
  // synchronously and ownership releases before the farewell: a frozen or
  // discarded tab must not keep a zombie lock over the group's audio.
  private handlePageHidden(): void {
    const audio = this.audio;
    if (audio != null && !audio.paused) {
      audio.pause();
    }
    const { status } = playerStore.getState();
    if (status === 'playing' || status === 'buffering' || status === 'loading') {
      playerStore.setState({ status: 'paused' });
    }
    if (this.link.holdsAudio()) {
      this.link.releaseAudio();
      this.publishSharedState('state');
    }
    this.relinquishedAtHandoff = false;
  }

  // The page returned from the back-forward cache. The lock it released on
  // hide may belong to another tab now, so the mirrored status settles
  // from what this tab can actually produce.
  private handlePageShown(): void {
    const audio = this.audio;
    const producing = audio != null && !audio.paused;
    if (producing || this.link.holdsAudio()) return;
    const { status } = playerStore.getState();
    if (status === 'playing' || status === 'buffering' || status === 'loading') {
      playerStore.setState({ status: 'paused' });
    }
  }

  // Stops playback and wipes account-scoped client state on logout or an
  // account switch. The snapshot for the outgoing account is removed so the
  // next sign-in starts clean. Undelivered play reports are dropped with the
  // account so one listener's listening can never be reported for another.
  resetForAccountChange(outgoingAccountId: string | null): void {
    // Detach from the old account's group first: the audio lock is
    // released and the peers stop hearing from this tab before its session
    // state disappears.
    this.sessionEpoch += 1;
    this.pendingOwnedAction = null;
    this.relinquishedAtHandoff = false;
    this.link.stop();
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
  // stops with the session as well, and the old group no longer receives
  // messages or owns the shared audio from this tab.
  handleSessionLost(): void {
    this.sessionEpoch += 1;
    this.pendingOwnedAction = null;
    this.relinquishedAtHandoff = false;
    this.link.stop();
    this.cancelPreload();
    if (this.audio != null && !this.audio.paused) {
      this.audio.pause();
    }
    playerStore.setState({ status: 'paused', link: initialTabLinkState() });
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
    // A separate tab keeps its own resume state and must never overwrite
    // the device snapshot the linked group restores from. A tab whose
    // playback choice is still pending, or a quiet follower mirroring a
    // playing owner, would persist a stale resume point over the
    // authoritative one.
    if (this.link.mode() === 'separate') return;
    if (this.link.mode() === 'unresolved' && this.link.isActive()) return;
    if (playerStore.getState().link.remoteAudio && !this.link.holdsAudio()) return;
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
    // A quiet linked follower leaves the operating-system controls to the
    // tab that actually produces the shared audio, so one listening session
    // never surfaces two media sessions for the account.
    if (this.link.canPublish() && !this.link.holdsAudio()) {
      syncMediaSession(undefined, null, false, this.mediaSessionHandlers());
      return;
    }
    const albumId = entry?.track.albumId;
    syncMediaSession(
      entry,
      albumId != null ? artworkUrl(albumId, 300) : null,
      playing,
      this.mediaSessionHandlers(),
    );
  }

  private mediaSessionHandlers() {
    return {
      play: () => this.togglePlayPause(),
      pause: () => this.ensureAudio().pause(),
      previous: () => this.previous(),
      next: () => this.next(),
      stop: () => this.clearQueue(),
      seekTo: (ms: number) => this.seekMs(ms),
      seekBy: (deltaMs: number) => this.nudgeSeconds(deltaMs / 1000),
    };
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

export { PlayerController };

export const player = new PlayerController();

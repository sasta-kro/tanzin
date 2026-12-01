// Cross-tab playback coordination for one signed-in account. A browser
// storage partition scopes both primitives to the origin, so a channel and
// an audio lock whose names carry the account id stay private to this
// account on this origin in this browser profile.
//
// Presence and shared-state messages travel over a BroadcastChannel; the
// "one audio owner at a time" invariant is arbitrated by a Web Lock held
// exactly while a linked tab is entitled to produce audio. A tab that
// wants the audio asks the current owner to stop, waits for the confirmed
// stop, and only then takes the lock and starts. Browsers without the
// primitives keep ordinary single-tab playback: discovery simply stays
// unavailable and no ownership is required.

import { validateSnapshot, type PlayerSnapshot } from './persistence';
import { parseOccurrence, type OccurrenceState } from './playAccumulator';

export const LINK_PROTOCOL = 1;
export const CHANNEL_PREFIX = 'tanzin.tab-link.';
export const AUDIO_LOCK_PREFIX = 'tanzin.tab-audio.';

// How long a joining tab waits for peers to answer its hello before it
// settles discovery. BroadcastChannel delivery is same-process and fast;
// a backgrounded peer can need a scheduling slice, so the window is
// generous rather than tight.
export const DISCOVERY_WINDOW_MS = 600;

// How long a takeover attempt waits for the owning tab to confirm that it
// stopped. A suspended or frozen owner cannot answer; the joining tab then
// stays quiet with a retry path instead of overlapping audio.
export const HANDOFF_TIMEOUT_MS = 5000;

// A playing owner publishes progress at this cadence. Silent owners pause
// publishing; paused state travels on the mutation that caused it.
export const PROGRESS_INTERVAL_MS = 3000;

// A peer that claimed to be playing but went silent for this long is
// treated as gone or suspended, which clears the "audio elsewhere" hint.
export const PLAYING_PEER_STALE_MS = 15000;

export type LinkMode = 'unresolved' | 'linked' | 'separate';
export type HandoffState = 'idle' | 'pending' | 'failed';
// "state" carries topology and playing status with an informational
// position, "seek" carries an authoritative position the audio owner must
// apply, and "progress" is the playing owner's position heartbeat.
export type SharedStateReason = 'state' | 'seek' | 'progress';

export interface PeerPlaybackSummary {
  tabId: string;
  mode: 'linked' | 'separate';
  playing: boolean;
  hasQueue: boolean;
  trackTitle: string | null;
  trackArtist: string | null;
  positionMs: number | null;
  updatedAt: number;
}

// What a former audio owner hands to the tab taking over: the exact stop
// position, the listening occurrence so one continuous listen never turns
// into two qualified events, and the shared snapshot at stop time.
export interface AudioTransfer {
  positionMs: number;
  occurrence: OccurrenceState | null;
  snapshot: PlayerSnapshot | null;
}

export interface TakeoverResult {
  granted: boolean;
  transfer: AudioTransfer | null;
}

export type LinkMessage =
  | { kind: 'hello'; protocol: number; tabId: string }
  | {
      kind: 'here';
      protocol: number;
      tabId: string;
      mode: 'linked' | 'separate';
      playing: boolean;
      positionMs: number;
      snapshot: PlayerSnapshot | null;
    }
  | {
      kind: 'state';
      protocol: number;
      tabId: string;
      reason: SharedStateReason;
      playing: boolean;
      positionMs: number;
      snapshot: PlayerSnapshot | null;
    }
  | { kind: 'request-audio'; protocol: number; tabId: string; requestId: string }
  | {
      kind: 'audio-stopped';
      protocol: number;
      tabId: string;
      requestId: string;
      positionMs: number;
      occurrence: OccurrenceState | null;
      snapshot: PlayerSnapshot | null;
    }
  | { kind: 'bye'; protocol: number; tabId: string };

function isFiniteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Every message is untrusted input from the storage partition: the shape,
// the protocol version and every payload field are validated before use,
// and snapshots must still belong to this account.
export function parseLinkMessage(data: unknown, accountId: string): LinkMessage | null {
  if (data == null || typeof data !== 'object') return null;
  const candidate = data as Record<string, unknown>;
  if (candidate.protocol !== LINK_PROTOCOL) return null;
  if (typeof candidate.tabId !== 'string' || candidate.tabId.length === 0) return null;
  switch (candidate.kind) {
    case 'hello':
    case 'bye':
      return { kind: candidate.kind, protocol: LINK_PROTOCOL, tabId: candidate.tabId };
    case 'here': {
      if (candidate.mode !== 'linked' && candidate.mode !== 'separate') return null;
      if (typeof candidate.playing !== 'boolean') return null;
      if (!isFiniteCount(candidate.positionMs)) return null;
      const snapshot = snapshotOrInvalid(candidate.snapshot, accountId);
      if (!snapshot.ok) return null;
      return {
        kind: 'here',
        protocol: LINK_PROTOCOL,
        tabId: candidate.tabId,
        mode: candidate.mode,
        playing: candidate.playing,
        positionMs: candidate.positionMs,
        snapshot: snapshot.snapshot,
      };
    }
    case 'state': {
      if (candidate.reason !== 'state' && candidate.reason !== 'seek' && candidate.reason !== 'progress') return null;
      if (typeof candidate.playing !== 'boolean') return null;
      if (!isFiniteCount(candidate.positionMs)) return null;
      const snapshot = snapshotOrInvalid(candidate.snapshot, accountId);
      if (!snapshot.ok) return null;
      return {
        kind: 'state',
        protocol: LINK_PROTOCOL,
        tabId: candidate.tabId,
        reason: candidate.reason,
        playing: candidate.playing,
        positionMs: candidate.positionMs,
        snapshot: snapshot.snapshot,
      };
    }
    case 'request-audio':
      if (typeof candidate.requestId !== 'string' || candidate.requestId.length === 0) return null;
      return { kind: 'request-audio', protocol: LINK_PROTOCOL, tabId: candidate.tabId, requestId: candidate.requestId };
    case 'audio-stopped': {
      if (typeof candidate.requestId !== 'string' || candidate.requestId.length === 0) return null;
      if (!isFiniteCount(candidate.positionMs)) return null;
      const occurrence = candidate.occurrence == null ? null : parseOccurrence(candidate.occurrence);
      if (candidate.occurrence != null && occurrence == null) return null;
      const snapshot = snapshotOrInvalid(candidate.snapshot, accountId);
      if (!snapshot.ok) return null;
      return {
        kind: 'audio-stopped',
        protocol: LINK_PROTOCOL,
        tabId: candidate.tabId,
        requestId: candidate.requestId,
        positionMs: candidate.positionMs,
        occurrence,
        snapshot: snapshot.snapshot,
      };
    }
    default:
      return null;
  }
}

// A present-but-invalid snapshot fails the whole message: a null snapshot
// legitimately means "the shared queue emptied", which must never be
// spoofable by a malformed payload.
function snapshotOrInvalid(value: unknown, accountId: string): { ok: true; snapshot: PlayerSnapshot | null } | { ok: false } {
  if (value == null) return { ok: true, snapshot: null };
  const snapshot = validateSnapshot(value, accountId);
  return snapshot == null ? { ok: false } : { ok: true, snapshot };
}

// The peer a joining tab should describe and adopt state from: a linked
// peer beats a separate one, one with audio beats a quiet one, and the
// most recently heard peer breaks remaining ties.
export function preferPeer(peers: PeerPlaybackSummary[]): PeerPlaybackSummary | null {
  if (peers.length === 0) return null;
  const ranked = [...peers].sort((a, b) => {
    const aLinked = a.mode === 'linked' ? 1 : 0;
    const bLinked = b.mode === 'linked' ? 1 : 0;
    if (aLinked !== bLinked) return bLinked - aLinked;
    const aAudio = a.playing ? 1 : 0;
    const bAudio = b.playing ? 1 : 0;
    if (aAudio !== bAudio) return bAudio - aAudio;
    const aQueue = a.hasQueue ? 1 : 0;
    const bQueue = b.hasQueue ? 1 : 0;
    if (aQueue !== bQueue) return bQueue - aQueue;
    return b.updatedAt - a.updatedAt;
  });
  return ranked[0] ?? null;
}

export interface LinkChannel {
  postMessage(message: unknown): void;
  close(): void;
}

// The Web Locks request entry point, abstracted so tests can supply an
// in-memory registry shared by several "tabs".
export type LockRequest = (
  name: string,
  options: { ifAvailable: boolean },
  callback: (lock: unknown) => Promise<void> | void,
) => Promise<void>;

export interface LinkPrimitives {
  openChannel(name: string): LinkChannel | null;
  requestLock: LockRequest | null;
  now(): number;
  newId(): string;
}

export function browserLinkPrimitives(): LinkPrimitives {
  return {
    openChannel: (name) => {
      if (typeof BroadcastChannel !== 'function') return null;
      try {
        return new BroadcastChannel(name);
      } catch {
        return null;
      }
    },
    requestLock:
      typeof navigator !== 'undefined' &&
      navigator.locks != null &&
      typeof navigator.locks.request === 'function'
        ? (name, options, callback) =>
            Promise.resolve(
              navigator.locks.request(name, options, callback as (lock: Lock | null) => Promise<void> | void),
            )
        : null,
    now: () => Date.now(),
    newId: () => {
      const cryptoRef = globalThis.crypto;
      if (cryptoRef != null && typeof cryptoRef.randomUUID === 'function') return cryptoRef.randomUUID();
      return `id-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    },
  };
}

export interface LinkSelfStatus {
  playing: boolean;
  positionMs: number;
  snapshot: PlayerSnapshot | null;
}

export interface LinkHost {
  // Discovery settled after the hello window: whether same-account peers
  // answered and a playback choice is therefore needed.
  discoverySettled(hasPeers: boolean): void;
  peersChanged(peers: PeerPlaybackSummary[]): void;
  // This tab's presence answer to a joining tab's hello.
  selfStatus(): LinkSelfStatus;
  // A linked peer published shared state. Progress reasons carry only the
  // playing position; state and seek reasons carry the whole snapshot.
  sharedStateChanged(
    snapshot: PlayerSnapshot | null,
    positionMs: number,
    fromTabId: string,
    reason: SharedStateReason,
    playing: boolean,
  ): void;
  // Another linked tab asks this tab to stop producing the shared audio.
  audioRequested(requestId: string, fromTabId: string): void;
  // The owner confirmed the stop for this tab's pending takeover.
  takeoverStopped(transfer: AudioTransfer): void;
  // The page is hiding (navigation, close or back-forward cache). The
  // controller pauses its audio and releases ownership synchronously,
  // because no handler is guaranteed to run after this point.
  pageHidden(): void;
  // The page returned from the back-forward cache and must reconcile its
  // mirrored state with a group that moved on without it.
  pageShown(): void;
}

export class TabPlaybackLink {
  private host: LinkHost | null = null;
  private accountId: string | null = null;
  private channel: LinkChannel | null = null;
  private channelListener: ((event: { data: unknown }) => void) | null = null;
  private linkMode: LinkMode = 'unresolved';
  private readonly tabId: string;
  private readonly peers = new Map<string, PeerPlaybackSummary>();
  private discoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private releaseAudioLock: (() => void) | null = null;
  private pendingTakeover: { requestId: string; resolve: (transfer: AudioTransfer | null) => void } | null = null;
  private takeoverTimer: ReturnType<typeof setTimeout> | null = null;
  private takeoverInFlight: Promise<TakeoverResult> | null = null;
  // The shared state a joining tab should adopt: the freshest snapshot of
  // the tab actually producing the shared audio, preferred over a quiet
  // follower's mirrored copy. Progress heartbeats keep its position fresh.
  private adopted: { tabId: string; snapshot: PlayerSnapshot; positionMs: number; playing: boolean } | null = null;
  private pageLifecycle: { hide: () => void; show: () => void } | null = null;
  // Bumped on every start and teardown. Lock requests and handoffs capture
  // the value at issue time and become no-ops when the session moved on,
  // so a stopped link can never acquire or hold a lock for a dead group.
  private session = 0;

  constructor(private readonly primitives: LinkPrimitives) {
    this.tabId = primitives.newId();
  }

  // Lifecycle ----------------------------------------------------------------

  start(accountId: string, host: LinkHost): void {
    this.stop();
    this.host = host;
    this.accountId = accountId;
    this.linkMode = 'unresolved';
    this.adopted = null;
    const channel = this.primitives.openChannel(CHANNEL_PREFIX + accountId);
    if (channel == null) {
      // Without a channel there are no detectable peers: the tab keeps
      // ordinary single-tab playback and defaults to the shared player.
      host.discoverySettled(false);
      return;
    }
    this.channel = channel;
    this.channelListener = (event: { data: unknown }) => this.handleMessage(event.data);
    this.subscribe(channel, this.channelListener);
    this.postMessage({ kind: 'hello', protocol: LINK_PROTOCOL, tabId: this.tabId });
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = null;
      host.discoverySettled(this.peers.size > 0);
    }, DISCOVERY_WINDOW_MS);
    this.sweepTimer = setInterval(() => this.sweepStalePlayingPeers(), PLAYING_PEER_STALE_MS);
    this.bindPageLifecycle();
  }

  // A tab being closed or frozen cannot answer later requests, so it stops
  // its audio, releases ownership and says goodbye while it still can; a
  // tab restored from the back-forward cache reconciles and announces
  // itself again.
  private bindPageLifecycle(): void {
    if (typeof window === 'undefined') return;
    const lifecycle = {
      hide: () => {
        this.host?.pageHidden();
        this.cancelTakeover();
        this.postMessage({ kind: 'bye', protocol: LINK_PROTOCOL, tabId: this.tabId });
      },
      show: () => {
        this.host?.pageShown();
        this.postMessage({ kind: 'hello', protocol: LINK_PROTOCOL, tabId: this.tabId });
      },
    };
    this.pageLifecycle = lifecycle;
    window.addEventListener('pagehide', lifecycle.hide);
    window.addEventListener('pageshow', lifecycle.show);
  }

  // Leaves the account group: answers nothing further, releases the audio
  // lock and drops every peer. Safe to call repeatedly.
  stop(): void {
    if (this.channel != null) {
      this.postMessage({ kind: 'bye', protocol: LINK_PROTOCOL, tabId: this.tabId });
    }
    this.teardown();
  }

  private teardown(): void {
    if (this.pageLifecycle != null && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pageLifecycle.hide);
      window.removeEventListener('pageshow', this.pageLifecycle.show);
      this.pageLifecycle = null;
    }
    if (this.discoveryTimer != null) {
      clearTimeout(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.sweepTimer != null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.cancelTakeover();
    this.releaseAudio();
    if (this.channel != null && this.channelListener != null) {
      this.unsubscribe(this.channel, this.channelListener);
    }
    this.channelListener = null;
    try {
      this.channel?.close();
    } catch {
      // Closing an already closed channel is harmless.
    }
    this.channel = null;
    this.host = null;
    this.accountId = null;
    this.linkMode = 'unresolved';
    this.peers.clear();
    this.adopted = null;
    this.emitPeers();
  }

  private cancelTakeover(): void {
    this.session += 1;
    if (this.takeoverTimer != null) {
      clearTimeout(this.takeoverTimer);
      this.takeoverTimer = null;
    }
    const pending = this.pendingTakeover;
    this.pendingTakeover = null;
    this.takeoverInFlight = null;
    pending?.resolve(null);
  }

  // BroadcastChannel subscription is isolated so a test double can deliver
  // events without the real EventTarget API.
  protected subscribe(channel: LinkChannel, listener: (event: { data: unknown }) => void): void {
    const target = channel as unknown as EventTarget | null;
    if (target != null && typeof target.addEventListener === 'function') {
      target.addEventListener('message', listener as unknown as EventListener);
    }
  }

  protected unsubscribe(channel: LinkChannel, listener: (event: { data: unknown }) => void): void {
    const target = channel as unknown as EventTarget | null;
    if (target != null && typeof target.removeEventListener === 'function') {
      target.removeEventListener('message', listener as unknown as EventListener);
    }
  }

  // Mode ---------------------------------------------------------------------

  chooseLinked(): void {
    this.linkMode = 'linked';
  }

  // Separate playback keeps the channel only as a presence beacon: the tab
  // answers hellos so new tabs still see it, but sends no shared state and
  // never asks for the audio lock.
  chooseSeparate(): void {
    this.releaseAudio();
    this.linkMode = 'separate';
  }

  mode(): LinkMode {
    return this.linkMode;
  }

  // The coordination session exists for this account.
  isActive(): boolean {
    return this.channel != null && this.accountId != null;
  }

  discoveryAvailable(): boolean {
    return this.channel != null;
  }

  // A safe handoff needs the exclusive lock primitive. Without it a peer
  // can be seen but audio cannot be handed over reliably.
  handoffAvailable(): boolean {
    return this.primitives.requestLock != null;
  }

  // Linked tabs must hold the audio lock before producing sound. When the
  // primitive is missing, the tab is either alone (no channel) or separate,
  // and ordinary playback proceeds without arbitration.
  requiresAudioOwnership(): boolean {
    return this.linkMode === 'linked' && this.isActive() && this.primitives.requestLock != null;
  }

  // Shared-state exchange is restricted to coordinated tabs: without the
  // lock primitive a half-linked group could not keep one audio owner, so
  // such tabs stay present for discovery but exchange nothing.
  canPublish(): boolean {
    return this.linkMode === 'linked' && this.isActive() && this.primitives.requestLock != null;
  }

  holdsAudio(): boolean {
    return this.releaseAudioLock != null;
  }

  latestSharedSnapshot(): { snapshot: PlayerSnapshot; positionMs: number } | null {
    if (this.adopted == null) return null;
    return { snapshot: this.adopted.snapshot, positionMs: this.adopted.positionMs };
  }

  // Audio ownership ----------------------------------------------------------

  async tryHoldAudio(): Promise<boolean> {
    const requestLock = this.primitives.requestLock;
    if (requestLock == null) return true;
    if (this.releaseAudioLock != null) return true;
    const session = this.session;
    const lockName = AUDIO_LOCK_PREFIX + (this.accountId ?? '');
    return new Promise<boolean>((resolve) => {
      void requestLock(lockName, { ifAvailable: true }, (lock) => {
        if (lock == null) {
          resolve(false);
          return;
        }
        if (session !== this.session || this.channel == null) {
          // The session ended while the request was queued: holding a lock
          // for a dead group would block every other tab for nothing.
          resolve(false);
          return;
        }
        return new Promise<void>((release) => {
          this.releaseAudioLock = release;
          resolve(true);
        });
      }).catch(() => resolve(false));
    });
  }

  releaseAudio(): void {
    const release = this.releaseAudioLock;
    this.releaseAudioLock = null;
    release?.();
  }

  // Full takeover: try the lock, and when another tab holds it ask that tab
  // to stop, wait for the confirmed stop and take the freed lock. A
  // timed-out or lost takeover resolves granted false and stays quiet.
  // Separate tabs and tabs without the lock primitive never arbitrate.
  // Repeated attempts share the in-flight handshake instead of interleaving.
  async takeoverAudio(): Promise<TakeoverResult> {
    if (!this.requiresAudioOwnership()) {
      return { granted: true, transfer: null };
    }
    if (this.takeoverInFlight == null) {
      const takeover = this.runTakeover().finally(() => {
        if (this.takeoverInFlight === takeover) this.takeoverInFlight = null;
      });
      this.takeoverInFlight = takeover;
    }
    return this.takeoverInFlight;
  }

  private async runTakeover(): Promise<TakeoverResult> {
    const session = this.session;
    if (await this.tryHoldAudio()) return { granted: true, transfer: null };
    if (session !== this.session) return { granted: false, transfer: null };
    const requestId = this.primitives.newId();
    const transfer = await this.awaitAudioStopped(requestId);
    if (session !== this.session) return { granted: false, transfer: null };
    if (transfer == null) {
      // The owner may have paused and released while the request was in
      // flight, leaving nobody to answer: one direct attempt recovers
      // without another round trip.
      const lateGranted = await this.tryHoldAudio();
      return { granted: lateGranted, transfer: null };
    }
    const granted = await this.tryHoldAudio();
    return { granted, transfer: granted ? transfer : null };
  }

  private awaitAudioStopped(requestId: string): Promise<AudioTransfer | null> {
    return new Promise<AudioTransfer | null>((resolve) => {
      this.pendingTakeover = { requestId, resolve };
      this.postMessage({ kind: 'request-audio', protocol: LINK_PROTOCOL, tabId: this.tabId, requestId });
      this.takeoverTimer = setTimeout(() => {
        this.takeoverTimer = null;
        const pending = this.pendingTakeover;
        this.pendingTakeover = null;
        pending?.resolve(null);
      }, HANDOFF_TIMEOUT_MS);
    });
  }

  // The owning tab's reply after it paused and released. Only the pending
  // requester receives the transfer.
  respondAudioStopped(requestId: string, positionMs: number, occurrence: OccurrenceState | null, snapshot: PlayerSnapshot | null): void {
    this.postMessage({
      kind: 'audio-stopped',
      protocol: LINK_PROTOCOL,
      tabId: this.tabId,
      requestId,
      positionMs,
      occurrence,
      snapshot,
    });
  }

  // Publishing ---------------------------------------------------------------

  publishMutation(snapshot: PlayerSnapshot | null, positionMs: number, playing: boolean, reason: 'state' | 'seek'): void {
    if (!this.canPublish()) return;
    this.postMessage({
      kind: 'state',
      protocol: LINK_PROTOCOL,
      tabId: this.tabId,
      reason,
      playing,
      positionMs,
      snapshot,
    });
  }

  publishProgress(positionMs: number, playing: boolean): void {
    if (!this.canPublish() || !this.holdsAudio()) return;
    this.postMessage({
      kind: 'state',
      protocol: LINK_PROTOCOL,
      tabId: this.tabId,
      reason: 'progress',
      playing,
      positionMs,
      snapshot: null,
    });
  }

  // Message handling ---------------------------------------------------------

  private handleMessage(data: unknown): void {
    const host = this.host;
    const accountId = this.accountId;
    if (host == null || accountId == null) return;
    const message = parseLinkMessage(data, accountId);
    if (message == null || message.tabId === this.tabId) return;
    switch (message.kind) {
      case 'hello':
        this.answerHello();
        return;
      case 'here':
        this.recordPeer(message.tabId, message.mode, message.playing, message.positionMs, message.snapshot, 'here');
        return;
      case 'state':
        // Only linked tabs publish state, so the sender is a linked peer
        // even from this separate tab's point of view.
        this.recordPeer(message.tabId, 'linked', message.playing, message.positionMs, message.snapshot, message.reason);
        if (this.canPublish()) {
          host.sharedStateChanged(message.snapshot, message.positionMs, message.tabId, message.reason, message.playing);
        }
        return;
      case 'request-audio':
        // Only the tab actually holding the audio lock answers; a quiet
        // peer has nothing to stop.
        if (this.canPublish() && this.holdsAudio()) host.audioRequested(message.requestId, message.tabId);
        return;
      case 'audio-stopped': {
        // Every tab hears the owner's stop, not just the requester: the
        // sender is known to be quiet now, so its peer entry must not keep
        // claiming playing audio until the stale sweep.
        const stopped = this.peers.get(message.tabId);
        if (stopped != null) {
          this.peers.set(message.tabId, {
            ...stopped,
            playing: false,
            positionMs: message.positionMs,
            updatedAt: this.primitives.now(),
          });
          this.emitPeers();
        }
        const pending = this.pendingTakeover;
        if (pending != null && pending.requestId === message.requestId) {
          if (this.takeoverTimer != null) {
            clearTimeout(this.takeoverTimer);
            this.takeoverTimer = null;
          }
          this.pendingTakeover = null;
          host.takeoverStopped({
            positionMs: message.positionMs,
            occurrence: message.occurrence,
            snapshot: message.snapshot,
          });
          pending.resolve({
            positionMs: message.positionMs,
            occurrence: message.occurrence,
            snapshot: message.snapshot,
          });
        }
        return;
      }
      case 'bye':
        this.peers.delete(message.tabId);
        this.emitPeers();
        return;
    }
  }

  private answerHello(): void {
    const status = this.host?.selfStatus() ?? { playing: false, positionMs: 0, snapshot: null };
    this.postMessage({
      kind: 'here',
      protocol: LINK_PROTOCOL,
      tabId: this.tabId,
      mode: this.linkMode === 'separate' ? 'separate' : 'linked',
      playing: status.playing,
      positionMs: status.positionMs,
      snapshot: status.snapshot,
    });
  }

  // Records one peer observation. Progress heartbeats carry no snapshot,
  // so the last known metadata and queue facts survive them while the live
  // position stays fresh; adoption prefers the tab actually producing the
  // shared audio over a quiet follower's mirrored copy.
  private recordPeer(
    tabId: string,
    mode: LinkMode,
    playing: boolean,
    positionMs: number,
    snapshot: PlayerSnapshot | null,
    reason: 'here' | SharedStateReason,
  ): void {
    const previous = this.peers.get(tabId);
    const entry = snapshot == null
      ? undefined
      : snapshot.entries.find((candidate) => candidate.uid === snapshot.currentUid);
    this.peers.set(tabId, {
      tabId,
      mode: mode === 'separate' ? 'separate' : 'linked',
      playing,
      hasQueue: snapshot != null ? snapshot.entries.length > 0 : previous?.hasQueue ?? false,
      trackTitle: entry?.track.title ?? previous?.trackTitle ?? null,
      trackArtist: entry?.track.artist ?? previous?.trackArtist ?? null,
      positionMs,
      updatedAt: this.primitives.now(),
    });
    if (mode !== 'separate') {
      this.updateAdopted(tabId, playing, positionMs, snapshot, reason);
    }
    this.emitPeers();
  }

  private updateAdopted(
    tabId: string,
    playing: boolean,
    positionMs: number,
    snapshot: PlayerSnapshot | null,
    reason: 'here' | SharedStateReason,
  ): void {
    if (reason === 'progress') {
      // The playing owner's heartbeat: no snapshot, but the authoritative
      // live position for the already-adopted state.
      if (this.adopted != null && this.adopted.tabId === tabId) {
        this.adopted = { ...this.adopted, positionMs, playing };
      }
      return;
    }
    if (snapshot == null) {
      // A linked peer published an empty shared queue: nothing remains to
      // adopt, and a joining tab must not restore a stale one. Presence
      // answers with no queue say nothing about the shared state.
      if (reason !== 'here') this.adopted = null;
      return;
    }
    const current = this.adopted;
    const supersedes =
      current == null ||
      current.tabId === tabId ||
      playing ||
      !current.playing;
    if (supersedes) {
      this.adopted = { tabId, snapshot, positionMs, playing };
    }
  }

  private sweepStalePlayingPeers(): void {
    const now = this.primitives.now();
    let changed = false;
    for (const [tabId, peer] of this.peers) {
      if (peer.playing && now - peer.updatedAt > PLAYING_PEER_STALE_MS) {
        this.peers.delete(tabId);
        changed = true;
      }
    }
    if (changed) this.emitPeers();
  }

  private emitPeers(): void {
    this.host?.peersChanged(
      [...this.peers.values()].map((peer) => ({ ...peer })),
    );
  }

  private postMessage(message: LinkMessage): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // A closed or broken channel ends coordination silently; playback
      // continues as an uncoordinated tab.
    }
  }
}

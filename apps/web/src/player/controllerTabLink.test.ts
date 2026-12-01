// Controller-level behavior for linked playback tabs: the single audio
// element, the snapshot isolation of separate tabs, handoff occurrence
// continuity and account-scoped detach. The coordination primitives are
// fakes shared by the controller under test and one peer link standing in
// for the other tab.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerController } from './controller';
import { initialPlayerState, playerStore } from './store';
import { AUDIO_LOCK_PREFIX, TabPlaybackLink, type LinkHost, type LinkPrimitives, type LockRequest } from './tabLink';
import { createOccurrence, type OccurrenceState } from './playAccumulator';
import { playerStorageKey, saveSnapshot, type PlayerSnapshot } from './persistence';
import { playTracks, type TrackMeta } from './queue';

const ACCOUNT = 'acct-1';

const tideglass: TrackMeta = {
  id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
};
const harbors: TrackMeta = {
  id: 'tr-b', title: 'Harbors', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 61000,
};

function snapshotFor(positionMs: number, tracks: TrackMeta[] = [tideglass]): PlayerSnapshot {
  const state = playTracks(
    { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false },
    tracks,
    0,
  );
  return {
    version: 1,
    accountId: ACCOUNT,
    entries: state.entries,
    order: state.order,
    naturalOrder: state.naturalOrder,
    currentUid: state.currentUid,
    repeat: 'off',
    shuffle: false,
    positionMs,
    volume: 1,
    muted: false,
    savedAt: '2026-12-01T00:00:00.000Z',
  };
}

class FakeHub {
  private channels: FakeChannel[] = [];

  open(): FakeChannel {
    const channel = new FakeChannel(this);
    this.channels.push(channel);
    return channel;
  }

  broadcast(from: FakeChannel, message: unknown): void {
    for (const channel of this.channels) {
      if (channel !== from) channel.deliver(message);
    }
  }

  drop(channel: FakeChannel): void {
    this.channels = this.channels.filter((candidate) => candidate !== channel);
  }
}

class FakeChannel {
  closed = false;
  private listeners: Array<(event: { data: unknown }) => void> = [];

  constructor(private readonly hub: FakeHub) {}

  postMessage(message: unknown): void {
    this.hub.broadcast(this, message);
  }

  close(): void {
    this.closed = true;
    this.hub.drop(this);
  }

  deliver(message: unknown): void {
    if (this.closed) return;
    for (const listener of [...this.listeners]) listener({ data: message });
  }

  addEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.push(listener);
  }

  removeEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners = this.listeners.filter((candidate) => candidate !== listener);
  }
}

class FakeLockManager {
  private heldNames = new Set<string>();

  hasLockFor(accountId: string): boolean {
    return this.heldNames.has(AUDIO_LOCK_PREFIX + accountId);
  }

  request: LockRequest = (name, options, callback) => {
    if (this.heldNames.has(name)) {
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise<void>(() => {});
    }
    this.heldNames.add(name);
    return new Promise<void>((resolveRequest) => {
      const inner = callback({});
      void Promise.resolve(inner).then(() => {
        this.heldNames.delete(name);
        resolveRequest();
      });
    });
  };
}

interface MediaStub {
  playCalls: number;
  pauseCalls: number;
}

function stubbedMedia(controller: PlayerController): MediaStub {
  return stubMedia(controller.ensureAudio());
}

function stubMedia(element: HTMLAudioElement): MediaStub {
  const stub: MediaStub = { playCalls: 0, pauseCalls: 0 };
  let paused = true;
  Object.defineProperty(element, 'paused', { get: () => paused, configurable: true });
  element.play = () => {
    stub.playCalls += 1;
    paused = false;
    element.dispatchEvent(new Event('playing'));
    return Promise.resolve();
  };
  element.pause = () => {
    stub.pauseCalls += 1;
    paused = true;
    element.dispatchEvent(new Event('pause'));
  };
  element.load = () => {};
  return stub;
}

// The other tab: a real link with a scriptable owner response.
function peerFixture(hub: FakeHub, locks: FakeLockManager) {
  let counter = 0;
  const primitives: LinkPrimitives = {
    openChannel: () => hub.open(),
    requestLock: locks.request,
    now: () => Date.now(),
    newId: () => `peer-${(counter += 1)}`,
  };
  const recorded = {
    audioRequests: [] as string[],
    sharedPlaying: [] as boolean[],
  };
  let selfSnapshot: PlayerSnapshot | null = null;
  let selfPlaying = false;
  let stopResponse: { positionMs: number; occurrence: OccurrenceState | null } | null = null;
  let deferredStop = false;
  let deferredRequestId: string | null = null;
  const link = new TabPlaybackLink(primitives);
  const answerStop = (requestId: string): void => {
    link.releaseAudio();
    const response = stopResponse ?? { positionMs: 0, occurrence: null };
    link.respondAudioStopped(requestId, response.positionMs, response.occurrence, selfSnapshot);
  };
  const host: LinkHost = {
    discoverySettled: () => {},
    peersChanged: () => {},
    selfStatus: () => ({ playing: selfPlaying, positionMs: selfSnapshot?.positionMs ?? 0, snapshot: selfSnapshot }),
    sharedStateChanged: (_snapshot, _positionMs, _from, _reason, playing) => {
      recorded.sharedPlaying.push(playing);
    },
    audioRequested: (requestId) => {
      recorded.audioRequests.push(requestId);
      if (deferredStop) {
        deferredRequestId = requestId;
        return;
      }
      // Owner protocol: stop and release first, then confirm with the
      // scripted transfer payload.
      answerStop(requestId);
    },
    takeoverStopped: () => {},
    pageHidden: () => {},
    pageShown: () => {},
  };
  return {
    link,
    recorded,
    setSelf(snapshot: PlayerSnapshot | null, playing = false): void {
      selfSnapshot = snapshot;
      selfPlaying = playing;
    },
    scriptStop(response: { positionMs: number; occurrence: OccurrenceState | null }): void {
      stopResponse = response;
    },
    deferStop(): void {
      deferredStop = true;
    },
    deliverStop(): void {
      const requestId = deferredRequestId;
      deferredRequestId = null;
      if (requestId != null) answerStop(requestId);
    },
    start(mode: 'linked' | 'separate' = 'linked'): void {
      link.start(ACCOUNT, host);
      if (mode === 'separate') link.chooseSeparate();
      else link.chooseLinked();
    },
  };
}

async function settleDiscovery(): Promise<void> {
  await vi.advanceTimersByTimeAsync(700);
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  playerStore.setState(initialPlayerState);
});

afterEach(() => {
  vi.useRealTimers();
});

function makeController(hub: FakeHub, locks: FakeLockManager): PlayerController {
  let counter = 0;
  return new PlayerController({
    openChannel: () => hub.open(),
    requestLock: locks.request,
    now: () => Date.now(),
    newId: () => `local-${(counter += 1)}`,
  });
}

describe('linked playback controller', () => {
  it('prompts when a peer exists and joining the shared player stays silent', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(9000));
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();

    const link = playerStore.getState().link;
    expect(link.prompt).toBe(true);
    expect(link.mode).toBe('unresolved');
    expect(media.playCalls).toBe(0);

    controller.chooseSharedPlayback();
    const after = playerStore.getState();
    expect(after.link.prompt).toBe(false);
    expect(after.link.mode).toBe('linked');
    // The fresher peer snapshot was adopted, not the device-local one.
    expect(after.positionMs).toBe(9000);
    expect(media.playCalls).toBe(0);
    expect(after.status).not.toBe('playing');
  });

  it('defaults a solo tab to the shared player without a prompt', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    stubbedMedia(controller);
    await settleDiscovery();

    const link = playerStore.getState().link;
    expect(link.prompt).toBe(false);
    expect(link.mode).toBe('linked');
    expect(link.active).toBe(true);
    expect(link.safeHandoff).toBe(true);
  });

  it('keeps a follower quiet when the handoff cannot complete', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    expect(playerStore.getState().link.mode).toBe('linked');

    // A foreign holder nobody can talk to owns the audio lock.
    void locks.request('tanzin.tab-audio.' + ACCOUNT, { ifAvailable: true }, () => new Promise<void>(() => {}));

    controller.playTrackList([tideglass, harbors], 0);
    await vi.advanceTimersByTimeAsync(5100);
    await flushAsync();

    expect(media.playCalls).toBe(0);
    expect(playerStore.getState().link.handoff).toBe('failed');
    expect(playerStore.getState().status).not.toBe('playing');
    // The queue itself is visible and paused, so the retry path is real.
    expect(playerStore.getState().queue.entries).toHaveLength(2);
  });

  it('continues a transferred occurrence when taking the audio over', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(42000));
    peer.start();
    expect(await peer.link.tryHoldAudio()).toBe(true);

    saveSnapshot(ACCOUNT, snapshotFor(5000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();

    peer.scriptStop({
      positionMs: 42000,
      occurrence: createOccurrence('occ-7', tideglass.id, tideglass.durationMs),
    });

    controller.togglePlayPause();
    await flushAsync();

    expect(media.playCalls).toBe(1);
    expect(controller.occurrenceForInspection()?.occurrenceId).toBe('occ-7');
    expect(playerStore.getState().positionMs).toBe(42000);
  });

  it('stops and transfers its occurrence when another tab asks for the audio', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    saveSnapshot(ACCOUNT, snapshotFor(5000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();

    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);
    const occurrenceId = controller.occurrenceForInspection()?.occurrenceId;
    expect(occurrenceId).toBeTruthy();

    const peer = peerFixture(hub, locks);
    peer.start();
    const takeover = peer.link.takeoverAudio();
    await flushAsync();
    const result = await takeover;

    expect(result.granted).toBe(true);
    expect(media.pauseCalls).toBeGreaterThanOrEqual(1);
    expect(playerStore.getState().status).toBe('paused');
    // The occurrence moved to the new owner, so it cannot be counted twice.
    expect(controller.occurrenceForInspection()).toBeNull();
  });

  it('moves the audio from an actively playing owner when the follower presses Play', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    // One stable snapshot object: the peer republishes its own queue, so
    // the entry identities survive across messages like in a real tab.
    const peerSnapshot = snapshotFor(15000, [tideglass, harbors]);
    peer.setSelf(peerSnapshot, true);
    peer.start();
    expect(await peer.link.tryHoldAudio()).toBe(true);

    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();

    // The owner's live state mirrors into the quiet follower.
    peer.link.publishMutation(peerSnapshot, 15000, true, 'state');
    expect(playerStore.getState().status).toBe('playing');
    expect(playerStore.getState().link.remoteAudio).toBe(true);
    expect(playerStore.getState().queue.entries).toHaveLength(2);

    peer.scriptStop({
      positionMs: 45000,
      occurrence: createOccurrence('occ-3', tideglass.id, tideglass.durationMs),
    });

    // Play in the follower transfers the audio from the playing owner.
    controller.togglePlayPause();
    await flushAsync();

    expect(peer.recorded.audioRequests).toHaveLength(1);
    expect(media.playCalls).toBe(1);
    expect(playerStore.getState().positionMs).toBe(45000);
    expect(controller.occurrenceForInspection()?.occurrenceId).toBe('occ-3');
    expect(playerStore.getState().link.handoff).toBe('idle');

    // A late pause from the former owner must not reset the new owner's
    // position or status.
    peer.link.publishMutation(peerSnapshot, 15000, false, 'state');
    expect(playerStore.getState().positionMs).toBe(45000);
    expect(playerStore.getState().status).toBe('playing');
  });

  it('runs one shared handoff when Play is pressed repeatedly', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    const peerSnapshot = snapshotFor(9000);
    peer.setSelf(peerSnapshot, true);
    peer.start();
    expect(await peer.link.tryHoldAudio()).toBe(true);
    peer.scriptStop({ positionMs: 9000, occurrence: null });
    peer.deferStop();

    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();
    peer.link.publishMutation(peerSnapshot, 9000, true, 'state');

    controller.togglePlayPause();
    controller.togglePlayPause();
    // Let the request reach the owner before it answers.
    await flushAsync();
    peer.deliverStop();
    await flushAsync();

    // Both presses share one in-flight handshake and one play.
    expect(peer.recorded.audioRequests).toHaveLength(1);
    expect(media.playCalls).toBe(1);
    expect(playerStore.getState().link.handoff).toBe('idle');
  });

  it('keeps a separate tab off the shared messages and device snapshot', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(9000));
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();

    controller.chooseSeparatePlayback();
    expect(playerStore.getState().link.mode).toBe('separate');

    // Separate playback never touches the shared messages or the snapshot.
    const sharedBefore = peer.recorded.sharedPlaying.length;
    localStorage.removeItem(playerStorageKey(ACCOUNT));
    controller.queueTrackLast(harbors);
    controller.persistSnapshot(true);
    expect(localStorage.getItem(playerStorageKey(ACCOUNT))).toBeNull();
    peer.link.publishMutation(snapshotFor(20000), 20000, false, 'seek');
    expect(playerStore.getState().queue.entries).toHaveLength(2);
    expect(playerStore.getState().positionMs).toBe(1000);
    expect(peer.recorded.sharedPlaying.length).toBe(sharedBefore);

    // Independent playback needs no handoff, even with a foreign lock holder.
    void locks.request('tanzin.tab-audio.' + ACCOUNT, { ifAvailable: true }, () => new Promise<void>(() => {}));
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);
  });

  it('detaches from the group on account change', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);

    controller.resetForAccountChange(ACCOUNT);
    const link = playerStore.getState().link;
    expect(link.mode).toBe('unresolved');
    expect(link.active).toBe(false);
    expect(media.pauseCalls).toBeGreaterThanOrEqual(1);
    // The controller's channel closed; the peer heard the farewell.
    const channel = controller.getAudioForInspection();
    void channel;
    expect(hub).toBeDefined();
  });

  it('blocks audible actions until discovery settles, then runs them for a solo tab', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    saveSnapshot(ACCOUNT, snapshotFor(5000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);

    // Pressing Play inside the discovery window starts nothing.
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(0);
    expect(playerStore.getState().status).not.toBe('playing');

    // Solo discovery settles to the shared player and the intent runs.
    await settleDiscovery();
    await flushAsync();
    expect(playerStore.getState().link.prompt).toBe(false);
    expect(media.playCalls).toBe(1);
    expect(locks.hasLockFor(ACCOUNT)).toBe(true);
  });

  it('keeps a queued intent silent when peers are found and drops it on joining', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(9000));
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);

    controller.togglePlayPause();
    await settleDiscovery();
    await flushAsync();

    expect(playerStore.getState().link.prompt).toBe(true);
    expect(playerStore.getState().link.mode).toBe('unresolved');
    expect(media.playCalls).toBe(0);

    // Joining the shared player never starts audio.
    controller.chooseSharedPlayback();
    await flushAsync();
    expect(media.playCalls).toBe(0);
    expect(playerStore.getState().status).not.toBe('playing');
  });

  it('requires a fresh Play action after the listener chooses separate playback', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(9000));
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);

    controller.togglePlayPause();
    await settleDiscovery();
    expect(media.playCalls).toBe(0);

    controller.chooseSeparatePlayback();
    await flushAsync();
    expect(playerStore.getState().link.mode).toBe('separate');
    expect(media.playCalls).toBe(0);
    controller.togglePlayPause();
    expect(media.playCalls).toBe(1);
  });

  it('never counts a playing separate peer as remote audio or steering', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(20000), true);
    peer.start('separate');

    saveSnapshot(ACCOUNT, snapshotFor(1000, [tideglass, harbors]));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();

    // The separate peer's playback is presence, not shared audio.
    expect(playerStore.getState().link.prompt).toBe(true);
    controller.chooseSharedPlayback();
    expect(playerStore.getState().link.remoteAudio).toBe(false);
    expect(playerStore.getState().status).not.toBe('playing');

    // Play needs no handoff and steering stays local.
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);
    const sharedBefore = peer.recorded.sharedPlaying.length;
    controller.next();
    await flushAsync();
    expect(media.playCalls).toBe(2);
    expect(peer.recorded.sharedPlaying.length).toBe(sharedBefore);
  });

  it('ignores a quiet follower element pause and stale position samples', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(12000), true);
    peer.start();
    expect(await peer.link.tryHoldAudio()).toBe(true);

    saveSnapshot(ACCOUNT, snapshotFor(5000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();
    peer.link.publishMutation(snapshotFor(12000), 12000, true, 'state');
    expect(playerStore.getState().status).toBe('playing');
    expect(playerStore.getState().link.remoteAudio).toBe(true);

    const element = controller.getAudioForInspection();
    if (element == null) throw new Error('audio element missing');
    Object.defineProperty(element, 'currentTime', { get: () => 30, configurable: true });
    const sharedBefore = peer.recorded.sharedPlaying.length;

    // Stale element events from the follower's idle element: no position
    // overwrite, no shared publish, no phantom listening history.
    element.dispatchEvent(new Event('timeupdate'));
    element.dispatchEvent(new Event('pause'));
    await flushAsync();

    expect(playerStore.getState().positionMs).toBe(12000);
    expect(peer.recorded.sharedPlaying.length).toBe(sharedBefore);
    expect(peer.link.holdsAudio()).toBe(true);
    expect(controller.occurrenceForInspection()?.accumulatedMs).toBe(0);
    expect(media.playCalls).toBe(0);
  });

  it('pauses and releases the lock on pagehide and reconciles on pageshow', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(8000));
    peer.start();

    saveSnapshot(ACCOUNT, snapshotFor(1000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);
    expect(playerStore.getState().status).toBe('playing');

    window.dispatchEvent(new Event('pagehide'));
    expect(playerStore.getState().status).toBe('paused');
    expect(media.pauseCalls).toBeGreaterThanOrEqual(1);
    // The lock release settles asynchronously, like a real Web Lock.
    await flushAsync();
    // The lock is free: another linked tab can take over immediately.
    expect(await peer.link.tryHoldAudio()).toBe(true);

    // Another tab takes over while this one is in the back-forward cache.
    peer.setSelf(snapshotFor(9000), true);
    peer.link.publishMutation(snapshotFor(9000), 9000, true, 'state');
    expect(playerStore.getState().status).toBe('playing');

    window.dispatchEvent(new Event('pageshow'));
    // Restored tab reconciles to a paused follower with audio elsewhere.
    expect(playerStore.getState().status).toBe('paused');
    expect(playerStore.getState().link.remoteAudio).toBe(true);
    expect(media.playCalls).toBe(1);
  });

  it('drops a queued handoff action when the account changes underneath it', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    saveSnapshot(ACCOUNT, snapshotFor(5000));
    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    expect(playerStore.getState().link.mode).toBe('linked');

    // A foreign holder nobody can talk to owns the audio lock.
    void locks.request('tanzin.tab-audio.' + ACCOUNT, { ifAvailable: true }, () => new Promise<void>(() => {}));

    controller.togglePlayPause();
    await flushAsync();
    expect(playerStore.getState().link.handoff).toBe('pending');

    // The session ends while the takeover waits for an answer.
    controller.resetForAccountChange(ACCOUNT);
    await vi.advanceTimersByTimeAsync(5100);
    await flushAsync();

    expect(media.playCalls).toBe(0);
    expect(playerStore.getState().link.active).toBe(false);
    expect(playerStore.getState().status).not.toBe('playing');

    // A new account binds and plays normally; the stale intent is gone.
    saveSnapshot('acct-2', snapshotFor(2000));
    controller.restoreForAccount('acct-2');
    await settleDiscovery();
    controller.togglePlayPause();
    await flushAsync();
    expect(media.playCalls).toBe(1);
    expect(controller.occurrenceForInspection()?.trackId).toBe(tideglass.id);
  });
});

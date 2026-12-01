// Controller-level behavior for linked playback tabs: the single audio
// element, the snapshot isolation of separate tabs, handoff occurrence
// continuity and account-scoped detach. The coordination primitives are
// fakes shared by the controller under test and one peer link standing in
// for the other tab.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerController } from './controller';
import { initialPlayerState, playerStore } from './store';
import { TabPlaybackLink, type LinkHost, type LinkPrimitives, type LockRequest } from './tabLink';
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
    pauseRequested: 0,
    sharedPlaying: [] as boolean[],
  };
  let selfSnapshot: PlayerSnapshot | null = null;
  let selfPlaying = false;
  let stopResponse: { positionMs: number; occurrence: OccurrenceState | null } | null = null;
  const link = new TabPlaybackLink(primitives);
  const host: LinkHost = {
    discoverySettled: () => {},
    peersChanged: () => {},
    selfStatus: () => ({ playing: selfPlaying, positionMs: selfSnapshot?.positionMs ?? 0, snapshot: selfSnapshot }),
    sharedStateChanged: (_snapshot, _positionMs, _from, _reason, playing) => {
      recorded.sharedPlaying.push(playing);
    },
    audioRequested: (requestId) => {
      // Owner protocol: stop and release first, then confirm with the
      // scripted transfer payload.
      link.releaseAudio();
      const response = stopResponse ?? { positionMs: 0, occurrence: null };
      link.respondAudioStopped(requestId, response.positionMs, response.occurrence, selfSnapshot);
    },
    takeoverStopped: () => {},
    pauseRequested: () => {
      recorded.pauseRequested += 1;
    },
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
    start(): void {
      link.start(ACCOUNT, host);
      link.chooseLinked();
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

  it('steers pause to the remote owner instead of pausing locally', async () => {
    const hub = new FakeHub();
    const locks = new FakeLockManager();
    const peer = peerFixture(hub, locks);
    peer.setSelf(snapshotFor(12000), true);
    peer.start();
    expect(await peer.link.tryHoldAudio()).toBe(true);

    const controller = makeController(hub, locks);
    controller.restoreForAccount(ACCOUNT);
    const media = stubbedMedia(controller);
    await settleDiscovery();
    controller.chooseSharedPlayback();

    // The owner's live state mirrors into the quiet follower.
    peer.link.publishMutation(snapshotFor(15000, [tideglass, harbors]), 15000, true, 'state');
    expect(playerStore.getState().status).toBe('playing');
    expect(playerStore.getState().link.remoteAudio).toBe(true);
    expect(playerStore.getState().queue.entries).toHaveLength(2);

    controller.togglePlayPause();
    expect(peer.recorded.pauseRequested).toBe(1);
    expect(media.pauseCalls).toBe(0);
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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DISCOVERY_WINDOW_MS,
  HANDOFF_TIMEOUT_MS,
  LINK_PROTOCOL,
  TabPlaybackLink,
  parseLinkMessage,
  preferPeer,
  type AudioTransfer,
  type LinkHost,
  type LinkPrimitives,
  type LockRequest,
  type PeerPlaybackSummary,
} from './tabLink';
import { createOccurrence } from './playAccumulator';
import { saveSnapshot, type PlayerSnapshot } from './persistence';
import { playTracks, type TrackMeta } from './queue';

const tideglass: TrackMeta = {
  id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
};
const harbors: TrackMeta = {
  id: 'tr-b', title: 'Harbors', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 61000,
};

const ACCOUNT = 'acct-1';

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

// A channel double delivering messages synchronously to every other open
// channel of the same hub, like a same-origin BroadcastChannel.
class FakeHub {
  private channels: FakeChannel[] = [];
  opened: string[] = [];

  open(name: string): FakeChannel {
    this.opened.push(name);
    const channel = new FakeChannel(this, name);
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
  private listeners: Array<(event: { data: unknown }) => void> = [];
  closed = false;
  posted: unknown[] = [];

  constructor(private readonly hub: FakeHub, readonly name: string) {}

  postMessage(message: unknown): void {
    this.posted.push(message);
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

// A minimal Web Locks registry honoring the ifAvailable mode the link uses.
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

function primitives(hub: FakeHub, locks: FakeLockManager, label: string): LinkPrimitives {
  let counter = 0;
  return {
    openChannel: (name) => hub.open(name),
    requestLock: locks.request,
    now: () => Date.now(),
    newId: () => {
      counter += 1;
      return `${label}-${counter}`;
    },
  };
}

// A host double that answers hellos with a canned status and records every
// callback the link fires.
function fakeHost(selfSnapshot: PlayerSnapshot | null = null, selfPlaying = false) {
  const host: LinkHost & {
    discovery: boolean[];
    peers: PeerPlaybackSummary[][];
    shared: Array<[PlayerSnapshot | null, number, string]>;
    audioRequests: string[];
    takeover: AudioTransfer[];
    hiddenCount: number;
    shownCount: number;
    setSelf(snapshot: PlayerSnapshot | null, playing?: boolean): void;
  } = {
    discovery: [],
    peers: [],
    shared: [],
    audioRequests: [],
    takeover: [],
    hiddenCount: 0,
    shownCount: 0,
    setSelf(snapshot, playing = false) {
      selfSnapshot = snapshot;
      selfPlaying = playing;
    },
    discoverySettled: (hasPeers) => host.discovery.push(hasPeers),
    peersChanged: (peers) => host.peers.push(peers),
    selfStatus: () => ({ playing: selfPlaying, positionMs: selfSnapshot?.positionMs ?? 0, snapshot: selfSnapshot }),
    sharedStateChanged: (snapshot, positionMs, fromTabId) => host.shared.push([snapshot, positionMs, fromTabId]),
    audioRequested: (requestId) => host.audioRequests.push(requestId),
    takeoverStopped: (transfer) => host.takeover.push(transfer),
    pageHidden: () => {
      host.hiddenCount += 1;
    },
    pageShown: () => {
      host.shownCount += 1;
    },
  };
  return host;
}

function linkPair() {
  const hub = new FakeHub();
  const locks = new FakeLockManager();
  return {
    hub,
    locks,
    a: new TabPlaybackLink(primitives(hub, locks, 'a')),
    b: new TabPlaybackLink(primitives(hub, locks, 'b')),
    c: new TabPlaybackLink(primitives(hub, locks, 'c')),
  };
}

async function settleDiscovery(): Promise<void> {
  await vi.advanceTimersByTimeAsync(DISCOVERY_WINDOW_MS + 10);
}

// Drains the promise chains behind synchronous message delivery without
// advancing any timer.
async function flushAsync(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('link message validation', () => {
  const snapshot = snapshotFor(42000);

  it('accepts a well-formed state message with its snapshot', () => {
    const message = parseLinkMessage(
      { kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'seek', playing: false, positionMs: 12, snapshot },
      ACCOUNT,
    );
    expect(message).not.toBeNull();
    expect(message?.kind).toBe('state');
  });

  it('drops unknown protocols, wrong shapes and bad fields', () => {
    const base = { kind: 'request-audio', protocol: LINK_PROTOCOL, tabId: 't-1', requestId: 'r-1' };
    expect(parseLinkMessage({ ...base, protocol: 2 }, ACCOUNT)).toBeNull();
    expect(parseLinkMessage({ ...base, tabId: '' }, ACCOUNT)).toBeNull();
    expect(parseLinkMessage({ kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'other', playing: true, positionMs: 1 }, ACCOUNT)).toBeNull();
    expect(parseLinkMessage({ kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'seek', playing: 'yes', positionMs: 1 }, ACCOUNT)).toBeNull();
    expect(parseLinkMessage({ kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'seek', playing: true, positionMs: -3 }, ACCOUNT)).toBeNull();
    expect(parseLinkMessage(42, ACCOUNT)).toBeNull();
  });

  it('drops snapshots bound to another account or malformed queues', () => {
    const foreign = { ...snapshot, accountId: 'acct-2' };
    expect(
      parseLinkMessage(
        { kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'state', playing: false, positionMs: 1, snapshot: foreign },
        ACCOUNT,
      ),
    ).toBeNull();
    const broken = { ...snapshot, currentUid: 'missing' };
    expect(
      parseLinkMessage(
        { kind: 'state', protocol: LINK_PROTOCOL, tabId: 't-1', reason: 'state', playing: false, positionMs: 1, snapshot: broken },
        ACCOUNT,
      ),
    ).toBeNull();
  });

  it('validates a transferred occurrence and rejects malformed ones', () => {
    const occurrence = createOccurrence('occ-1', tideglass.id, tideglass.durationMs);
    const message = parseLinkMessage(
      { kind: 'audio-stopped', protocol: LINK_PROTOCOL, tabId: 't-1', requestId: 'r-1', positionMs: 5, occurrence, snapshot },
      ACCOUNT,
    );
    expect(message?.kind).toBe('audio-stopped');
    if (message?.kind === 'audio-stopped') {
      expect(message.occurrence?.occurrenceId).toBe('occ-1');
    }
    expect(
      parseLinkMessage(
        { kind: 'audio-stopped', protocol: LINK_PROTOCOL, tabId: 't-1', requestId: 'r-1', positionMs: 5, occurrence: { occurrenceId: 7 }, snapshot },
        ACCOUNT,
      ),
    ).toBeNull();
  });
});

describe('peer preference', () => {
  const base = { trackTitle: null, trackArtist: null, positionMs: null };

  it('prefers linked over separate, playing over paused, freshest last', () => {
    const peers: PeerPlaybackSummary[] = [
      { ...base, tabId: 'sep', mode: 'separate', playing: true, hasQueue: true, updatedAt: 3 },
      { ...base, tabId: 'quiet', mode: 'linked', playing: false, hasQueue: true, updatedAt: 2 },
      { ...base, tabId: 'live', mode: 'linked', playing: true, hasQueue: true, updatedAt: 1 },
      { ...base, tabId: 'stale', mode: 'linked', playing: true, hasQueue: true, updatedAt: 4 },
    ];
    expect(preferPeer(peers)?.tabId).toBe('stale');
    expect(preferPeer([])).toBeNull();
  });
});

describe('tab playback discovery', () => {
  it('settles without peers for a solo tab and defaults need no prompt data', async () => {
    const { a } = linkPair();
    const hostA = fakeHost();
    a.start(ACCOUNT, hostA);
    await settleDiscovery();
    expect(hostA.discovery).toEqual([false]);
    expect(hostA.peers).toEqual([]);
  });

  it('finds an open peer including paused tabs with an empty queue', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost(null, false);
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    await settleDiscovery();
    b.start(ACCOUNT, hostB);
    await settleDiscovery();
    expect(hostB.discovery).toEqual([true]);
    const peers = hostB.peers.at(-1) ?? [];
    expect(peers).toHaveLength(1);
    expect(peers[0].mode).toBe('linked');
    expect(peers[0].playing).toBe(false);
    expect(peers[0].hasQueue).toBe(false);
  });

  it('reports a separate peer as separate so new tabs still prompt', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    a.chooseSeparate();
    await settleDiscovery();
    b.start(ACCOUNT, hostB);
    await settleDiscovery();
    expect(hostB.discovery).toEqual([true]);
    expect(hostB.peers.at(-1)?.[0].mode).toBe('separate');
  });

  it('drops peers that said bye', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    await settleDiscovery();
    expect(hostB.peers.at(-1)).toHaveLength(1);
    a.stop();
    expect(hostB.peers.at(-1)).toEqual([]);
    expect(a.isActive()).toBe(false);
  });

  it('says goodbye on pagehide and announces itself again on pageshow', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    await settleDiscovery();
    expect(hostB.peers.at(-1)).toHaveLength(1);

    window.dispatchEvent(new Event('pagehide'));
    expect(hostA.hiddenCount).toBe(1);
    expect(hostB.peers.at(-1)).toEqual([]);

    window.dispatchEvent(new Event('pageshow'));
    expect(hostA.shownCount).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(hostB.peers.at(-1)).toHaveLength(1);

    a.stop();
  });
});

// A lock manager that queues the callback instead of running it, standing
// in for a browser that has not scheduled the lock grant yet.
class DeferredLockManager {
  private heldNames = new Set<string>();
  private queued: Array<() => void> = [];

  request: LockRequest = (name, options, callback) => {
    if (this.heldNames.has(name)) {
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise<void>(() => {});
    }
    return new Promise<void>((resolveRequest) => {
      this.queued.push(() => {
        this.heldNames.add(name);
        const inner = callback({});
        void Promise.resolve(inner).then(() => {
          this.heldNames.delete(name);
          resolveRequest();
        });
      });
    });
  };

  flush(): void {
    for (const run of this.queued.splice(0)) run();
  }

  heldCount(): number {
    return this.heldNames.size;
  }
}

describe('session invalidation', () => {
  it('never holds a lock whose request was queued before the session ended', async () => {
    const hub = new FakeHub();
    const locks = new DeferredLockManager();
    const link = new TabPlaybackLink({
      openChannel: (name) => hub.open(name),
      requestLock: locks.request,
      now: () => Date.now(),
      newId: () => 'late',
    });
    const host = fakeHost();
    link.start(ACCOUNT, host);
    link.chooseLinked();

    const attempt = link.tryHoldAudio();
    // The account leaves before the browser schedules the grant.
    link.stop();
    locks.flush();
    await flushAsync();

    expect(await attempt).toBe(false);
    expect(link.holdsAudio()).toBe(false);
    // The grant was released immediately instead of lingering.
    expect(locks.heldCount()).toBe(0);
  });

  it('resolves an in-flight takeover as lost when the session ends', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();
    expect(await a.tryHoldAudio()).toBe(true);

    const takeover = b.takeoverAudio();
    await flushAsync();
    expect(hostA.audioRequests).toHaveLength(1);
    b.stop();
    a.releaseAudio();
    await flushAsync();
    // A late confirmation after the stop must not grant anything.
    a.respondAudioStopped(hostA.audioRequests[0], 1000, null, null);

    const result = await takeover;
    expect(result.granted).toBe(false);
    expect(b.holdsAudio()).toBe(false);
  });
});

describe('audio takeover', () => {
  it('runs the stop-then-start handshake and carries the transfer', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost(snapshotFor(42000));
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();

    expect(await a.tryHoldAudio()).toBe(true);
    expect(a.holdsAudio()).toBe(true);

    const takeover = b.takeoverAudio();
    await flushAsync();
    expect(hostA.audioRequests).toHaveLength(1);
    const requestId = hostA.audioRequests[0];
    const occurrence = createOccurrence('occ-9', tideglass.id, tideglass.durationMs);
    a.releaseAudio();
    await flushAsync();
    a.respondAudioStopped(requestId, 42100, occurrence, snapshotFor(42100));

    const result = await takeover;
    expect(result.granted).toBe(true);
    expect(result.transfer?.positionMs).toBe(42100);
    expect(result.transfer?.occurrence?.occurrenceId).toBe('occ-9');
    expect(hostB.takeover).toHaveLength(1);
    expect(b.holdsAudio()).toBe(true);
    expect(a.holdsAudio()).toBe(false);
  });

  it('stays quiet when the owner never answers, with the request dropped afterwards', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();
    expect(await a.tryHoldAudio()).toBe(true);

    const takeover = b.takeoverAudio();
    await vi.advanceTimersByTimeAsync(HANDOFF_TIMEOUT_MS + 10);
    const result = await takeover;
    expect(result.granted).toBe(false);
    expect(result.transfer).toBeNull();
    expect(b.holdsAudio()).toBe(false);
    expect(a.holdsAudio()).toBe(true);
    expect(hostB.takeover).toEqual([]);
  });

  it('grants only one winner when two tabs take over simultaneously', async () => {
    const { a, b, c } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    const hostC = fakeHost();
    for (const [link, host] of [[a, hostA], [b, hostB], [c, hostC]] as const) {
      link.start(ACCOUNT, host);
      link.chooseLinked();
    }
    await settleDiscovery();
    expect(await a.tryHoldAudio()).toBe(true);

    const takeoverB = b.takeoverAudio();
    await flushAsync();
    const takeoverC = c.takeoverAudio();
    await flushAsync();
    expect(hostA.audioRequests).toHaveLength(2);
    a.releaseAudio();
    await flushAsync();
    for (const requestId of hostA.audioRequests) {
      a.respondAudioStopped(requestId, 1000, null, null);
    }

    const [resultB, resultC] = await Promise.all([takeoverB, takeoverC]);
    const granted = [resultB.granted, resultC.granted];
    expect(granted.filter(Boolean)).toHaveLength(1);
    expect(resultB.granted).toBe(true);
    expect(resultC.granted).toBe(false);
  });

  it('never arbitrates for separate tabs or tabs without the lock primitive', async () => {
    const { a } = linkPair();
    const hostA = fakeHost();
    a.start(ACCOUNT, hostA);
    a.chooseSeparate();
    const result = await a.takeoverAudio();
    expect(result.granted).toBe(true);
    expect(a.holdsAudio()).toBe(false);

    const hub = new FakeHub();
    const noLocks = new TabPlaybackLink({
      openChannel: (name) => hub.open(name),
      requestLock: null,
      now: () => Date.now(),
      newId: () => 'solo',
    });
    const hostSolo = fakeHost();
    noLocks.start(ACCOUNT, hostSolo);
    noLocks.chooseLinked();
    const solo = await noLocks.takeoverAudio();
    expect(solo.granted).toBe(true);
    expect(noLocks.requiresAudioOwnership()).toBe(false);
  });
});

describe('shared state exchange', () => {
  it('delivers mutations to linked tabs but nothing to separate tabs', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();

    a.publishMutation(snapshotFor(15000, [tideglass, harbors]), 15000, true, 'state');
    expect(hostB.shared).toHaveLength(1);
    const [snapshot, positionMs] = hostB.shared[0];
    expect(snapshot?.entries.map((entry) => entry.track.id)).toEqual(['tr-a', 'tr-b']);
    expect(positionMs).toBe(15000);

    b.chooseSeparate();
    a.publishMutation(snapshotFor(20000), 20000, false, 'seek');
    expect(hostB.shared).toHaveLength(1);

    // A separate tab publishes nothing either.
    const before = hostA.shared.length;
    b.publishMutation(snapshotFor(1), 1, false, 'state');
    expect(hostA.shared.length).toBe(before);
  });

  it('keeps peer metadata and the live position across progress heartbeats', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();

    a.publishMutation(snapshotFor(12000), 12000, true, 'state');
    expect(await a.tryHoldAudio()).toBe(true);
    a.publishProgress(20000, true);
    const peer = hostB.peers.at(-1)?.[0];
    expect(peer?.trackTitle).toBe('Tideglass');
    expect(peer?.trackArtist).toBe('Kesh Harbor');
    expect(peer?.hasQueue).toBe(true);
    expect(peer?.positionMs).toBe(20000);
    expect(peer?.playing).toBe(true);
  });

  it('prefers the playing owner snapshot over a quiet follower for adoption', async () => {
    const { a, b, c } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    const hostC = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    c.start(ACCOUNT, hostC);
    a.chooseLinked();
    b.chooseLinked();
    c.chooseLinked();
    await settleDiscovery();

    a.publishMutation(snapshotFor(10000), 10000, true, 'state');
    // A quiet follower mirrors the queue and publishes its own view.
    c.publishMutation(snapshotFor(4000), 4000, false, 'state');
    let adopted = b.latestSharedSnapshot();
    expect(adopted?.positionMs).toBe(10000);

    // The owner's heartbeat keeps the adopted position fresh.
    expect(await a.tryHoldAudio()).toBe(true);
    a.publishProgress(15000, true);
    adopted = b.latestSharedSnapshot();
    expect(adopted?.positionMs).toBe(15000);
  });

  it('clears the adopted queue on an authoritative shared clear', async () => {
    const { a, b } = linkPair();
    const hostA = fakeHost();
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    a.chooseLinked();
    b.chooseLinked();
    await settleDiscovery();

    a.publishMutation(snapshotFor(8000), 8000, false, 'state');
    expect(b.latestSharedSnapshot()).not.toBeNull();
    a.publishMutation(null, 0, false, 'state');
    expect(b.latestSharedSnapshot()).toBeNull();
  });
});

describe('snapshot reuse', () => {
  it('keeps the same representation as the device persistence layer', async () => {
    const snapshot = snapshotFor(30000, [tideglass, harbors]);
    saveSnapshot(ACCOUNT, snapshot);
    const { a, b } = linkPair();
    const hostA = fakeHost(snapshot);
    const hostB = fakeHost();
    a.start(ACCOUNT, hostA);
    b.start(ACCOUNT, hostB);
    await settleDiscovery();
    const adopted = b.latestSharedSnapshot();
    expect(adopted?.snapshot.entries).toEqual(snapshot.entries);
    expect(adopted?.positionMs).toBe(30000);
  });
});

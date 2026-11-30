import { beforeEach, describe, expect, it } from 'vitest';
import {
  PLAYER_STORAGE_PREFIX,
  clearAllSnapshots,
  clearSnapshot,
  loadSnapshot,
  parseSnapshot,
  playerStorageKey,
  saveSnapshot,
  type PlayerSnapshot,
} from './persistence';
import { playTracks, type TrackMeta } from './queue';

const tideglass: TrackMeta = {
  id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
};

function snapshotFor(accountId: string, overrides: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  const state = playTracks(
    { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false },
    [tideglass],
    0,
  );
  return {
    version: 1,
    accountId,
    entries: state.entries,
    order: state.order,
    naturalOrder: state.naturalOrder,
    currentUid: state.currentUid,
    repeat: 'all',
    shuffle: false,
    positionMs: 42000,
    volume: 0.6,
    muted: false,
    savedAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe('player persistence', () => {
  it('namespaces snapshots per account', () => {
    saveSnapshot('acct-1', snapshotFor('acct-1'));
    saveSnapshot('acct-2', snapshotFor('acct-2', { positionMs: 999 }));

    expect(playerStorageKey('acct-1')).toBe(PLAYER_STORAGE_PREFIX + 'acct-1');
    expect(loadSnapshot('acct-1')?.positionMs).toBe(42000);
    expect(loadSnapshot('acct-2')?.positionMs).toBe(999);
    expect(localStorage.getItem('acct-1')).toBeNull();
  });

  it('round-trips queue order and preferences without session material', () => {
    const snapshot = snapshotFor('acct-1');
    saveSnapshot('acct-1', snapshot);
    const restored = loadSnapshot('acct-1');
    expect(restored).toEqual(snapshot);
    const serialized = localStorage.getItem(playerStorageKey('acct-1')) as string;
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('session');
  });

  it('rejects malformed, foreign-account and stale payloads', () => {
    const valid = JSON.stringify(snapshotFor('acct-1'));
    expect(parseSnapshot(valid, 'acct-1')).not.toBeNull();
    // A snapshot saved under another account must never restore here.
    expect(parseSnapshot(valid, 'acct-2')).toBeNull();
    expect(parseSnapshot('{broken', 'acct-1')).toBeNull();
    expect(parseSnapshot('[]', 'acct-1')).toBeNull();
    expect(parseSnapshot(JSON.stringify({ ...JSON.parse(valid), version: 99 }), 'acct-1')).toBeNull();
    expect(
      parseSnapshot(JSON.stringify({ ...JSON.parse(valid), currentUid: 'not-in-queue' }), 'acct-1'),
    ).toBeNull();
    expect(
      parseSnapshot(JSON.stringify({ ...JSON.parse(valid), volume: 7 }), 'acct-1')?.volume,
    ).toBe(1);
  });

  it('clears a single snapshot and sweeps every account snapshot', () => {
    saveSnapshot('acct-1', snapshotFor('acct-1'));
    saveSnapshot('acct-2', snapshotFor('acct-2'));
    clearSnapshot('acct-1');
    expect(loadSnapshot('acct-1')).toBeNull();
    expect(loadSnapshot('acct-2')).not.toBeNull();

    clearAllSnapshots();
    expect(loadSnapshot('acct-2')).toBeNull();
  });
});

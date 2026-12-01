// Device-local player persistence under the authenticated account. Only
// non-sensitive playback hints are stored: queue metadata, playback position
// and audio preferences. Credentials, session material and invitation tokens
// never enter this namespace, and stored values are treated as untrusted
// input on restore.

import type { QueueEntry, RepeatMode } from './queue';

export const PLAYER_STORAGE_PREFIX = 'tanzin.player.';
const SNAPSHOT_VERSION = 1;

export interface PlayerSnapshot {
  version: number;
  accountId: string;
  entries: QueueEntry[];
  order: string[];
  naturalOrder: string[];
  currentUid: string | null;
  repeat: RepeatMode;
  shuffle: boolean;
  positionMs: number;
  volume: number;
  muted: boolean;
  savedAt: string;
}

export function playerStorageKey(accountId: string): string {
  return PLAYER_STORAGE_PREFIX + accountId;
}

// The entry a snapshot means as current: the declared one when it resolves,
// otherwise the first entry, so a stale mixed view still lands on a real
// row. Peer descriptions that must not adopt a fallback entry resolve the
// declared entry themselves.
export function snapshotCurrentEntry(snapshot: PlayerSnapshot): QueueEntry | undefined {
  return snapshot.entries.find((candidate) => candidate.uid === snapshot.currentUid) ?? snapshot.entries[0];
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function saveSnapshot(accountId: string, snapshot: PlayerSnapshot): void {
  const store = storage();
  if (store == null) return;
  try {
    store.setItem(playerStorageKey(accountId), JSON.stringify({ ...snapshot, accountId }));
  } catch {
    // Persistence is a hint, never a hard requirement; quota or privacy-mode
    // failures leave playback unaffected.
  }
}

export function loadSnapshot(accountId: string): PlayerSnapshot | null {
  const store = storage();
  if (store == null) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(playerStorageKey(accountId));
  } catch {
    return null;
  }
  if (raw == null) return null;
  return parseSnapshot(raw, accountId);
}

// Validates the stored value before use: localStorage content is untrusted
// input and may be stale, malformed or bound to a different account.
export function parseSnapshot(raw: string, accountId: string): PlayerSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return validateSnapshot(parsed, accountId);
}

// Validates an already-decoded snapshot value. Shared with the cross-tab
// link, whose message payloads use the same representation and the same
// trust rules: a snapshot that does not belong to this account, or whose
// queue shape is off, is dropped whole.
export function validateSnapshot(value: unknown, accountId: string): PlayerSnapshot | null {
  if (value == null || typeof value !== 'object') return null;
  const candidate = value as Partial<PlayerSnapshot>;
  if (candidate.version !== SNAPSHOT_VERSION) return null;
  if (candidate.accountId !== accountId) return null;
  if (!Array.isArray(candidate.entries) || !Array.isArray(candidate.order)) return null;
  if (candidate.entries.length === 0) return null;
  if (!candidate.entries.every(isValidEntry)) return null;
  if (!candidate.order.every((uid) => typeof uid === 'string')) return null;
  const natural = Array.isArray(candidate.naturalOrder) ? candidate.naturalOrder : candidate.order;
  const known = new Set(candidate.entries.map((entry) => entry.uid));
  if (!natural.every((uid) => typeof uid === 'string' && known.has(uid))) return null;
  if (candidate.currentUid != null && !known.has(candidate.currentUid)) return null;
  return {
    version: SNAPSHOT_VERSION,
    accountId,
    entries: candidate.entries,
    order: candidate.order.filter((uid) => known.has(uid)),
    naturalOrder: natural.filter((uid) => known.has(uid)),
    currentUid: candidate.currentUid ?? null,
    repeat: isRepeatMode(candidate.repeat) ? candidate.repeat : 'off',
    shuffle: candidate.shuffle === true,
    positionMs: boundedNumber(candidate.positionMs, 0),
    volume: typeof candidate.volume === 'number' ? Math.min(Math.max(candidate.volume, 0), 1) : 1,
    muted: candidate.muted === true,
    savedAt: typeof candidate.savedAt === 'string' ? candidate.savedAt : '',
  };
}

function isValidEntry(entry: unknown): entry is QueueEntry {
  if (entry == null || typeof entry !== 'object') return false;
  const candidate = entry as Partial<QueueEntry>;
  return (
    typeof candidate.uid === 'string' &&
    candidate.track != null &&
    typeof candidate.track === 'object' &&
    typeof (candidate.track as TrackLike).id === 'string' &&
    typeof (candidate.track as TrackLike).title === 'string' &&
    typeof (candidate.track as TrackLike).durationMs === 'number'
  );
}

interface TrackLike {
  id: string;
  title: string;
  durationMs: number;
}

function isRepeatMode(value: unknown): value is RepeatMode {
  return value === 'off' || value === 'all' || value === 'one';
}

function boundedNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function clearSnapshot(accountId: string): void {
  const store = storage();
  if (store == null) return;
  try {
    store.removeItem(playerStorageKey(accountId));
  } catch {
    // Ignore storage failures on cleanup.
  }
}

// Removes every player snapshot on the device, used on sign out when the
// account identity is already gone.
export function clearAllSnapshots(): void {
  const store = storage();
  if (store == null) return;
  try {
    const doomed: string[] = [];
    for (let index = 0; index < store.length; index++) {
      const key = store.key(index);
      if (key != null && key.startsWith(PLAYER_STORAGE_PREFIX)) {
        doomed.push(key);
      }
    }
    doomed.forEach((key) => store.removeItem(key));
  } catch {
    // Ignore storage failures on cleanup.
  }
}

// Pure queue topology and transitions. Every function returns a new state and
// never touches audio or persistence, so queue behavior stays deterministic
// and testable. Entries carry their own uid, so the same track can appear
// multiple times as distinct queue entries.

export interface TrackMeta {
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  album: string;
  albumId?: string;
  trackNumber?: number;
  discNumber?: number;
  year?: number;
  durationMs: number;
}

export interface QueueEntry {
  uid: string;
  track: TrackMeta;
}

export type RepeatMode = 'off' | 'all' | 'one';

export interface QueueState {
  entries: QueueEntry[];
  // order lists every uid in play order. While shuffle is active it diverges
  // from the insertion order, which naturalOrder preserves for restore.
  order: string[];
  naturalOrder: string[];
  currentUid: string | null;
  repeat: RepeatMode;
  shuffle: boolean;
}

export const REPEAT_MODES: RepeatMode[] = ['off', 'all', 'one'];

// Deterministic randomness is injectable; production passes Math.random.
export type RandomSource = () => number;

export function emptyQueue(): QueueState {
  return { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false };
}

export function newUid(rand: RandomSource = Math.random): string {
  const cryptoRef = globalThis.crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return cryptoRef.randomUUID();
  }
  return `uid-${Math.floor(rand() * 0xffffffff).toString(36)}-${Date.now().toString(36)}`;
}

export function trackFromApi(track: {
  id: string;
  title: string;
  artist: string;
  artistId?: string | null;
  album: string;
  albumId?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  year?: number | null;
  durationMs: number;
}): TrackMeta {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    artistId: track.artistId ?? undefined,
    album: track.album,
    albumId: track.albumId ?? undefined,
    trackNumber: track.trackNumber ?? undefined,
    discNumber: track.discNumber ?? undefined,
    year: track.year ?? undefined,
    durationMs: track.durationMs,
  };
}

export function makeEntries(tracks: TrackMeta[]): QueueEntry[] {
  return tracks.map((track) => ({ uid: newUid(), track }));
}

export function currentEntry(state: QueueState): QueueEntry | undefined {
  if (state.currentUid == null) return undefined;
  return state.entries.find((entry) => entry.uid === state.currentUid);
}

function neighbors(state: QueueState, uid: string | null): { previous: string | null; next: string | null } {
  if (uid == null || state.order.length === 0) return { previous: null, next: null };
  const index = state.order.indexOf(uid);
  if (index === -1) return { previous: null, next: null };
  const previous = index > 0 ? state.order[index - 1] : null;
  const next = index < state.order.length - 1 ? state.order[index + 1] : null;
  return { previous, next };
}

export function hasPrevious(state: QueueState): boolean {
  if (state.currentUid == null) return false;
  return neighbors(state, state.currentUid).previous != null;
}

export function hasNext(state: QueueState): boolean {
  if (state.currentUid == null) return state.order.length > 0;
  return neighbors(state, state.currentUid).next != null;
}

export function nextUid(state: QueueState): string | null {
  if (state.currentUid == null) return state.order[0] ?? null;
  return neighbors(state, state.currentUid).next;
}

export function previousUid(state: QueueState): string | null {
  if (state.currentUid == null) return null;
  return neighbors(state, state.currentUid).previous;
}

function shuffled<T>(items: T[], rand: RandomSource): T[] {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const temp = result[i];
    result[i] = result[j];
    result[j] = temp;
  }
  return result;
}

function orderFor(state: QueueState, firstUid: string, rand: RandomSource): string[] {
  if (!state.shuffle) return state.naturalOrder;
  const rest = state.naturalOrder.filter((uid) => uid !== firstUid);
  return [firstUid, ...shuffled(rest, rand)];
}

// Starts a fresh queue from a track list, keeping the shuffle and repeat
// preferences. The chosen entry always plays first, shuffled or not.
export function playTracks(
  state: QueueState,
  tracks: TrackMeta[],
  startIndex = 0,
  rand: RandomSource = Math.random,
): QueueState {
  if (tracks.length === 0) return clearQueue(state);
  const boundedIndex = Math.min(Math.max(startIndex, 0), tracks.length - 1);
  const entries = makeEntries(tracks);
  const naturalOrder = entries.map((entry) => entry.uid);
  const next: QueueState = {
    ...state,
    entries,
    naturalOrder,
    currentUid: naturalOrder[boundedIndex],
  };
  next.order = orderFor(next, next.currentUid as string, rand);
  return next;
}

// Jumps playback to an existing entry without reordering. The play order is
// kept as-is so manual play-next pins survive the jump.
export function playEntry(state: QueueState, uid: string): QueueState {
  if (!state.entries.some((entry) => entry.uid === uid)) return state;
  return { ...state, currentUid: uid };
}

function insertAfterCurrent(state: QueueState, entry: QueueEntry, atEnd: boolean): QueueState {
  const entries = [...state.entries, entry];
  const naturalOrder = atEnd
    ? [...state.naturalOrder, entry.uid]
    : insertInto(state.naturalOrder, entry.uid, state.currentUid);
  const next: QueueState = { ...state, entries, naturalOrder, order: naturalOrder };
  if (state.shuffle) {
    // Play-next keeps its position in the play order; appended tracks land
    // at the end of the shuffled order.
    next.order = atEnd
      ? [...state.order, entry.uid]
      : insertInto(state.order, entry.uid, state.currentUid);
  }
  return next;
}

function insertInto(source: string[], uid: string, afterUid: string | null): string[] {
  if (afterUid == null) return [...source, uid];
  const index = source.indexOf(afterUid);
  if (index === -1) return [...source, uid];
  const result = source.slice();
  result.splice(index + 1, 0, uid);
  return result;
}

export function playNext(state: QueueState, track: TrackMeta): QueueState {
  return insertAfterCurrent(state, { uid: newUid(), track }, false);
}

export function addLast(state: QueueState, track: TrackMeta): QueueState {
  return insertAfterCurrent(state, { uid: newUid(), track }, true);
}

// Removes one entry. Removing the current entry ends that playback slot; the
// caller decides whether to advance or stop.
export function removeEntry(state: QueueState, uid: string): QueueState {
  const entries = state.entries.filter((entry) => entry.uid !== uid);
  const order = state.order.filter((id) => id !== uid);
  const naturalOrder = state.naturalOrder.filter((id) => id !== uid);
  return {
    ...state,
    entries,
    order,
    naturalOrder,
    currentUid: state.currentUid === uid ? null : state.currentUid,
  };
}

// Moves an entry one position up or down in the play order. Duplicates of the
// same track move independently because each carries its own uid.
export function moveEntry(state: QueueState, uid: string, direction: 'up' | 'down'): QueueState {
  const from = state.order.indexOf(uid);
  if (from === -1) return state;
  const to = direction === 'up' ? from - 1 : from + 1;
  if (to < 0 || to >= state.order.length) return state;
  const order = state.order.slice();
  const [moved] = order.splice(from, 1);
  order.splice(to, 0, moved);
  return { ...state, order };
}

export function clearQueue(state: QueueState): QueueState {
  return { ...state, entries: [], order: [], naturalOrder: [], currentUid: null };
}

// Manual skip: repeat-one does not trap the listener; repeat-all wraps.
export function skipNext(state: QueueState): QueueState {
  if (state.currentUid == null) {
    return state.order.length > 0 ? { ...state, currentUid: state.order[0] } : state;
  }
  if (hasNext(state)) {
    return { ...state, currentUid: nextUid(state) };
  }
  if (state.repeat === 'all' && state.order.length > 0) {
    return { ...state, currentUid: state.order[0] };
  }
  return state;
}

// Previous behaves like most players: replay the current entry when it has
// been running for a while, otherwise move back one entry. The caller passes
// the live position; when the result is the same entry it restarts at zero.
export function skipPrevious(state: QueueState, positionMs: number, replayThresholdMs = 3000): QueueState {
  if (state.currentUid == null) return state;
  if (positionMs > replayThresholdMs) return state;
  const previous = previousUid(state);
  if (previous != null) return { ...state, currentUid: previous };
  if (state.repeat === 'all' && state.order.length > 0) {
    return { ...state, currentUid: state.order[state.order.length - 1] };
  }
  return state;
}

// Auto-advance at natural end of a track. Repeat-one replays the same entry,
// repeat-all wraps, and without repeat the queue finishes and goes idle.
export function advanceAfterCompletion(state: QueueState): { state: QueueState; finished: boolean } {
  if (state.repeat === 'one' && state.currentUid != null) {
    return { state, finished: false };
  }
  if (hasNext(state)) {
    return { state: { ...state, currentUid: nextUid(state) }, finished: false };
  }
  if (state.repeat === 'all' && state.order.length > 0) {
    return { state: { ...state, currentUid: state.order[0] }, finished: false };
  }
  return { state: { ...state, currentUid: null }, finished: true };
}

// Toggling shuffle reshuffles the upcoming entries while the current track
// keeps playing. Turning it off restores the original entry order.
export function toggleShuffle(state: QueueState, rand: RandomSource = Math.random): QueueState {
  if (!state.shuffle) {
    const first = state.currentUid ?? state.naturalOrder[0] ?? null;
    const next: QueueState = { ...state, shuffle: true, currentUid: first };
    next.order = orderFor(next, first as string, rand);
    return next;
  }
  const next: QueueState = { ...state, shuffle: false, order: state.naturalOrder };
  if (state.currentUid != null && !state.naturalOrder.includes(state.currentUid)) {
    return { ...next, currentUid: null };
  }
  return next;
}

export function cycleRepeat(state: QueueState): QueueState {
  const index = REPEAT_MODES.indexOf(state.repeat);
  return { ...state, repeat: REPEAT_MODES[(index + 1) % REPEAT_MODES.length] };
}

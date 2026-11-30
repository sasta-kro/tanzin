import { describe, expect, it } from 'vitest';
import {
  addLast,
  advanceAfterCompletion,
  clearQueue,
  currentEntry,
  cycleRepeat,
  emptyQueue,
  makeEntries,
  moveEntry,
  playEntry,
  playNext,
  playTracks,
  removeEntry,
  skipNext,
  skipPrevious,
  toggleShuffle,
  trackFromApi,
  type QueueState,
  type TrackMeta,
} from './queue';

// Fixed sequences make shuffle outcomes assertable.
function sequenced(values: number[]) {
  let index = 0;
  return () => {
    const value = values[index % values.length];
    index += 1;
    return value;
  };
}

const tideglass: TrackMeta = {
  id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', trackNumber: 1, durationMs: 72000,
};
const lowWater: TrackMeta = {
  id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', trackNumber: 2, durationMs: 18000,
};
const northPier: TrackMeta = {
  id: 'tr-c', title: 'North Pier', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', trackNumber: 3, durationMs: 18000,
};
const wool: TrackMeta = {
  id: 'tr-d', title: 'Wool and Neon', artist: 'Hana Ferro', artistId: 'ar-h',
  album: 'Wool and Neon', albumId: 'al-b', trackNumber: 1, durationMs: 180000,
};

function titles(state: QueueState): string[] {
  return state.order.map((uid) => state.entries.find((entry) => entry.uid === uid)?.track.title ?? '?');
}

describe('queue transitions', () => {
  it('starts a queue at the chosen entry and keeps distinct uids per entry', () => {
    const state = playTracks(emptyQueue(), [tideglass, lowWater, northPier], 1);
    expect(currentEntry(state)?.track.title).toBe('Low Water Light');
    expect(new Set(state.order).size).toBe(state.entries.length);
    // Without shuffle the album order is preserved and playback starts in
    // place rather than promoting the chosen track.
    expect(state.order).toEqual(state.naturalOrder);
    expect(titles(state)).toEqual(['Tideglass', 'Low Water Light', 'North Pier']);
  });

  it('keeps duplicate track occurrences as separate entries that move independently', () => {
    let state = playTracks(emptyQueue(), [tideglass, wool]);
    state = playNext(state, tideglass);
    const duplicated = state.entries.filter((entry) => entry.track.id === tideglass.id);
    expect(duplicated).toHaveLength(2);
    expect(new Set(duplicated.map((entry) => entry.uid)).size).toBe(2);
    // Play next lands immediately after the current entry.
    expect(titles(state)).toEqual(['Tideglass', 'Tideglass', 'Wool and Neon']);

    // Moving one occurrence by uid touches only that occurrence.
    const duplicateUid = duplicated[1].uid;
    const beforeMove = state.order;
    state = moveEntry(state, duplicateUid, 'up');
    expect(state.order[0]).toBe(duplicateUid);
    expect(state.order[1]).toBe(beforeMove[0]);
    expect(state.entries.filter((entry) => entry.track.id === tideglass.id)).toHaveLength(2);

    // Removing one occurrence leaves the other playable.
    state = removeEntry(state, duplicated[0].uid);
    expect(state.entries.filter((entry) => entry.track.id === tideglass.id)).toHaveLength(1);
    expect(titles(state)).toEqual(['Tideglass', 'Wool and Neon']);
  });

  it('plays next right after the current entry and appends at the end', () => {
    let state = playTracks(emptyQueue(), [tideglass, lowWater, northPier], 0);
    state = playNext(state, wool);
    expect(titles(state)).toEqual(['Tideglass', 'Wool and Neon', 'Low Water Light', 'North Pier']);

    state = addLast(state, lowWater);
    expect(titles(state)).toEqual(['Tideglass', 'Wool and Neon', 'Low Water Light', 'North Pier', 'Low Water Light']);
  });

  it('skips forward, wraps with repeat all, and holds the boundary without repeat', () => {
    const base = playTracks(emptyQueue(), [tideglass, lowWater, northPier], 0);

    let state = skipNext(base);
    expect(currentEntry(state)?.track.title).toBe('Low Water Light');

    const last = skipNext(skipNext(state));
    expect(currentEntry(last)?.track.title).toBe('North Pier');
    // Without repeat the final skip holds on the last entry.
    expect(skipNext(last)).toEqual(last);

    const wrapAll = { ...last, repeat: 'all' as const };
    expect(currentEntry(skipNext(wrapAll))?.track.title).toBe('Tideglass');
  });

  it('replays the current entry after three seconds and otherwise steps back', () => {
    const state = skipNext(playTracks(emptyQueue(), [tideglass, lowWater], 0));

    expect(skipPrevious(state, 4000)).toEqual(state);
    expect(skipPrevious(state, 2999).currentUid).toBe(state.order[0]);
    expect(currentEntry(skipPrevious(state, 2000))?.track.title).toBe('Tideglass');
  });

  it('auto-advances at track end with repeat modes', () => {
    const base = skipNext(playTracks(emptyQueue(), [tideglass, lowWater], 0));

    // Repeat one keeps the entry and lets the caller replay it.
    const one = { ...base, repeat: 'one' as const };
    const kept = advanceAfterCompletion(one);
    expect(kept).toEqual({ state: one, finished: false });

    const finished = advanceAfterCompletion(base);
    expect(finished.finished).toBe(true);
    expect(finished.state.currentUid).toBeNull();

    const all = { ...base, repeat: 'all' as const };
    const wrapped = advanceAfterCompletion(all);
    expect(currentEntry(wrapped.state)?.track.title).toBe('Tideglass');
    expect(wrapped.finished).toBe(false);
  });

  it('shuffles deterministically from the injected random source and restores order', () => {
    const base = playTracks(emptyQueue(), [tideglass, lowWater, northPier, wool], 0);

    const seeded = toggleShuffle(base, sequenced([0, 0.5, 0.25]));
    expect(seeded.shuffle).toBe(true);
    expect(currentEntry(seeded)?.track.title).toBe('Tideglass');
    // The seeded source sorts the remaining titles by index selection.
    expect(titles(seeded)[0]).toBe('Tideglass');
    expect(new Set(seeded.order)).toEqual(new Set(base.order));

    const restored = toggleShuffle(seeded);
    expect(restored.shuffle).toBe(false);
    expect(titles(restored)).toEqual(['Tideglass', 'Low Water Light', 'North Pier', 'Wool and Neon']);
  });

  it('shuffles the upcoming entries deterministically and keeps the order on jumps', () => {
    let state = playTracks(emptyQueue(), [tideglass, lowWater, northPier], 0);
    state = playNext(state, wool);
    state = toggleShuffle(state, sequenced([0]));
    // Shuffling reshuffles the whole upcoming list; the seeded source fully
    // determines the result.
    expect(titles(state)).toEqual(['Tideglass', 'Low Water Light', 'North Pier', 'Wool and Neon']);

    const target = state.entries.find((entry) => entry.track.title === 'North Pier')?.uid as string;
    const jumped = playEntry(state, target);
    expect(currentEntry(jumped)?.track.title).toBe('North Pier');
    // Jumping keeps the shuffled order intact.
    expect(titles(jumped)).toEqual(titles(state));
  });

  it('cycles repeat modes and clears the queue', () => {
    let state = emptyQueue();
    expect(state.repeat).toBe('off');
    state = cycleRepeat(state);
    expect(state.repeat).toBe('all');
    state = cycleRepeat(state);
    expect(state.repeat).toBe('one');
    state = cycleRepeat(state);
    expect(state.repeat).toBe('off');

    state = playTracks(state, [tideglass], 0);
    state = clearQueue(state);
    expect(state.entries).toHaveLength(0);
    expect(state.currentUid).toBeNull();
  });

  it('removing the current entry releases that playback slot', () => {
    const state = playTracks(emptyQueue(), [tideglass, lowWater], 0);
    const removed = removeEntry(state, state.currentUid as string);
    expect(removed.currentUid).toBeNull();
    expect(removed.entries).toHaveLength(1);
  });

  it('converts API tracks without mutating optional reference fields', () => {
    const converted = trackFromApi({
      id: 'tr-x', title: 'Static Bouquet', artist: 'Hana Ferro', album: 'Wool and Neon', durationMs: 15000,
      artistId: null, albumId: null, trackNumber: null, year: null,
    });
    expect(converted.artistId).toBeUndefined();
    expect(converted.year).toBeUndefined();
    expect(makeEntries([converted])[0].uid).not.toBe(makeEntries([converted])[0].uid);
  });
});

import { describe, expect, it } from 'vitest';
import { activeLyricLineIndex, isSyncedLyrics, type LyricLineView } from './lyrics';

const synced: LyricLineView[] = [
  { startMs: 1000, text: 'first' },
  { startMs: 4500, text: 'second' },
  { startMs: 8000, text: 'third' },
];

describe('lyric line selection', () => {
  it('sits on the last line at or before the position', () => {
    expect(activeLyricLineIndex(synced, 0)).toBe(-1);
    expect(activeLyricLineIndex(synced, 999)).toBe(-1);
    expect(activeLyricLineIndex(synced, 1000)).toBe(0);
    expect(activeLyricLineIndex(synced, 4499)).toBe(0);
    expect(activeLyricLineIndex(synced, 4500)).toBe(1);
    expect(activeLyricLineIndex(synced, 120000)).toBe(2);
  });

  it('handles unsynced and empty content', () => {
    expect(activeLyricLineIndex([], 5000)).toBe(-1);
    const plain: LyricLineView[] = [
      { startMs: null, text: 'a' },
      { startMs: null, text: 'b' },
    ];
    expect(activeLyricLineIndex(plain, 5000)).toBe(-1);
  });
});

describe('sync detection', () => {
  it('is synced only when every line carries a start', () => {
    expect(isSyncedLyrics(synced)).toBe(true);
    expect(isSyncedLyrics([])).toBe(false);
    expect(isSyncedLyrics([{ startMs: null, text: 'plain' }])).toBe(false);
    expect(isSyncedLyrics([{ startMs: 10, text: 'a' }, { startMs: null, text: 'b' }])).toBe(false);
  });
});

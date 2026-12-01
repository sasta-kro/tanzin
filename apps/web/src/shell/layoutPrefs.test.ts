import { afterEach, describe, expect, it } from 'vitest';
import {
  LAYOUT_STORAGE_KEY,
  LYRICS_DEFAULT_WIDTH,
  LYRICS_MAX_WIDTH,
  LYRICS_MIN_WIDTH,
  NAV_DEFAULT_WIDTH,
  NAV_MAX_WIDTH,
  NAV_MIN_WIDTH,
  clampLyricsWidth,
  clampNavWidth,
  defaultLayoutPrefs,
  loadLayoutPrefs,
  parseLayoutPrefs,
  saveLayoutPrefs,
} from './layoutPrefs';

describe('layout width clamping', () => {
  it('keeps navigation widths inside the usable band', () => {
    expect(clampNavWidth(NAV_MIN_WIDTH - 500)).toBe(NAV_MIN_WIDTH);
    expect(clampNavWidth(NAV_MAX_WIDTH + 500)).toBe(NAV_MAX_WIDTH);
    expect(clampNavWidth(240.6)).toBe(241);
    expect(clampNavWidth(Number.NaN)).toBe(NAV_DEFAULT_WIDTH);
  });

  it('keeps lyrics pane widths inside the usable band', () => {
    expect(clampLyricsWidth(0)).toBe(LYRICS_MIN_WIDTH);
    expect(clampLyricsWidth(9999)).toBe(LYRICS_MAX_WIDTH);
    expect(clampLyricsWidth(320.4)).toBe(320);
    expect(clampLyricsWidth(Number.POSITIVE_INFINITY)).toBe(LYRICS_DEFAULT_WIDTH);
  });
});

describe('layout preference parsing', () => {
  it('falls back to defaults for malformed or foreign documents', () => {
    expect(parseLayoutPrefs('not json')).toEqual(defaultLayoutPrefs());
    expect(parseLayoutPrefs('null')).toEqual(defaultLayoutPrefs());
    expect(parseLayoutPrefs('[]')).toEqual(defaultLayoutPrefs());
    expect(parseLayoutPrefs(JSON.stringify({ version: 99, navWidth: 300 }))).toEqual(defaultLayoutPrefs());
  });

  it('accepts a valid document and clamps hostile widths', () => {
    const parsed = parseLayoutPrefs(
      JSON.stringify({
        version: 1,
        navWidth: 4000,
        navCollapsed: 'yes',
        lyricsWidth: 10,
        lyricsOpen: 1,
      }),
    );
    expect(parsed).toEqual({
      version: 1,
      navWidth: NAV_MAX_WIDTH,
      navCollapsed: false,
      lyricsWidth: LYRICS_MIN_WIDTH,
      lyricsOpen: false,
    });
  });

  it('keeps honest persisted values untouched', () => {
    const parsed = parseLayoutPrefs(
      JSON.stringify({
        version: 1,
        navWidth: 260,
        navCollapsed: true,
        lyricsWidth: 384,
        lyricsOpen: true,
      }),
    );
    expect(parsed).toEqual({
      version: 1,
      navWidth: 260,
      navCollapsed: true,
      lyricsWidth: 384,
      lyricsOpen: true,
    });
  });
});

describe('layout preference storage', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('round-trips preferences through device-local storage', () => {
    saveLayoutPrefs({
      version: 1,
      navWidth: 248,
      navCollapsed: true,
      lyricsWidth: 400,
      lyricsOpen: true,
    });
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY) != null).toBe(true);
    expect(loadLayoutPrefs()).toEqual({
      version: 1,
      navWidth: 248,
      navCollapsed: true,
      lyricsWidth: 400,
      lyricsOpen: true,
    });
  });

  it('returns defaults when nothing is stored', () => {
    expect(loadLayoutPrefs()).toEqual(defaultLayoutPrefs());
  });
});

// Device-local listening layout: left navigation pane width and collapse,
// right lyrics pane width and open state. Like the player snapshot these are
// non-sensitive hints only; stored values are untrusted input and are
// validated and clamped on restore. No credentials or account material ever
// enter this namespace.

export const LAYOUT_STORAGE_KEY = 'tanzin.layout';
const LAYOUT_VERSION = 1;

// Left navigation bounds in CSS pixels. The collapsed rail has a fixed
// width and is never resized.
export const NAV_MIN_WIDTH = 200;
export const NAV_MAX_WIDTH = 360;
export const NAV_DEFAULT_WIDTH = 224;
export const NAV_RAIL_WIDTH = 68;

// Right lyrics pane bounds in CSS pixels.
export const LYRICS_MIN_WIDTH = 288;
export const LYRICS_MAX_WIDTH = 544;
export const LYRICS_DEFAULT_WIDTH = 352;

export interface LayoutPrefs {
  version: number;
  navWidth: number;
  navCollapsed: boolean;
  lyricsWidth: number;
  lyricsOpen: boolean;
}

export function defaultLayoutPrefs(): LayoutPrefs {
  return {
    version: LAYOUT_VERSION,
    navWidth: NAV_DEFAULT_WIDTH,
    navCollapsed: false,
    lyricsWidth: LYRICS_DEFAULT_WIDTH,
    lyricsOpen: false,
  };
}

export function clampNavWidth(width: number): number {
  if (!Number.isFinite(width)) return NAV_DEFAULT_WIDTH;
  return Math.min(NAV_MAX_WIDTH, Math.max(NAV_MIN_WIDTH, Math.round(width)));
}

export function clampLyricsWidth(width: number): number {
  if (!Number.isFinite(width)) return LYRICS_DEFAULT_WIDTH;
  return Math.min(LYRICS_MAX_WIDTH, Math.max(LYRICS_MIN_WIDTH, Math.round(width)));
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function saveLayoutPrefs(prefs: LayoutPrefs): void {
  const store = storage();
  if (store == null) return;
  try {
    store.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify({
        version: LAYOUT_VERSION,
        navWidth: clampNavWidth(prefs.navWidth),
        navCollapsed: prefs.navCollapsed === true,
        lyricsWidth: clampLyricsWidth(prefs.lyricsWidth),
        lyricsOpen: prefs.lyricsOpen === true,
      }),
    );
  } catch {
    // Layout persistence is a hint; quota or privacy-mode failures leave
    // the current session fully usable with defaults on the next visit.
  }
}

export function loadLayoutPrefs(): LayoutPrefs {
  const store = storage();
  if (store == null) return defaultLayoutPrefs();
  let raw: string | null = null;
  try {
    raw = store.getItem(LAYOUT_STORAGE_KEY);
  } catch {
    return defaultLayoutPrefs();
  }
  if (raw == null) return defaultLayoutPrefs();
  return parseLayoutPrefs(raw);
}

// Validates and clamps a stored document before use; anything malformed
// falls back to the defaults rather than partially applying.
export function parseLayoutPrefs(raw: string): LayoutPrefs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultLayoutPrefs();
  }
  if (parsed == null || typeof parsed !== 'object') return defaultLayoutPrefs();
  const candidate = parsed as Partial<LayoutPrefs>;
  if (candidate.version !== LAYOUT_VERSION) return defaultLayoutPrefs();
  return {
    version: LAYOUT_VERSION,
    navWidth:
      typeof candidate.navWidth === 'number' ? clampNavWidth(candidate.navWidth) : NAV_DEFAULT_WIDTH,
    navCollapsed: candidate.navCollapsed === true,
    lyricsWidth:
      typeof candidate.lyricsWidth === 'number'
        ? clampLyricsWidth(candidate.lyricsWidth)
        : LYRICS_DEFAULT_WIDTH,
    lyricsOpen: candidate.lyricsOpen === true,
  };
}

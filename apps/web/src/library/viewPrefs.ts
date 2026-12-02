// Device-local Library display choices: playlist view mode and sibling
// sort order. Like the layout and player preferences these are
// non-sensitive hints only; stored values are untrusted input and are
// validated on restore. No credentials or account material ever enter
// this namespace.

export const LIBRARY_STORAGE_KEY = 'tanzin.library';
const LIBRARY_PREFS_VERSION = 1;

export type LibraryViewMode = 'grid' | 'list';
export type LibrarySortMode = 'default' | 'name' | 'updatedAt';

export interface LibraryPrefs {
  version: number;
  viewMode: LibraryViewMode;
  sortMode: LibrarySortMode;
}

// The grid with the server-reported order is what existing installs have
// always seen, so it stays the default.
export function defaultLibraryPrefs(): LibraryPrefs {
  return {
    version: LIBRARY_PREFS_VERSION,
    viewMode: 'grid',
    sortMode: 'default',
  };
}

function isViewMode(value: unknown): value is LibraryViewMode {
  return value === 'grid' || value === 'list';
}

function isSortMode(value: unknown): value is LibrarySortMode {
  return value === 'default' || value === 'name' || value === 'updatedAt';
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function saveLibraryPrefs(prefs: LibraryPrefs): void {
  const store = storage();
  if (store == null) return;
  try {
    store.setItem(
      LIBRARY_STORAGE_KEY,
      JSON.stringify({
        version: LIBRARY_PREFS_VERSION,
        viewMode: isViewMode(prefs.viewMode) ? prefs.viewMode : 'grid',
        sortMode: isSortMode(prefs.sortMode) ? prefs.sortMode : 'default',
      }),
    );
  } catch {
    // Display persistence is a hint; quota or privacy-mode failures keep
    // the current session fully usable with defaults on the next visit.
  }
}

export function loadLibraryPrefs(): LibraryPrefs {
  const store = storage();
  if (store == null) return defaultLibraryPrefs();
  let raw: string | null = null;
  try {
    raw = store.getItem(LIBRARY_STORAGE_KEY);
  } catch {
    return defaultLibraryPrefs();
  }
  if (raw == null) return defaultLibraryPrefs();
  return parseLibraryPrefs(raw);
}

// Validates a stored document before use. Unknown enum values fall back
// per field so a partially unknown document cannot blank every choice,
// while a foreign version resets the whole document to today's defaults.
export function parseLibraryPrefs(raw: string): LibraryPrefs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultLibraryPrefs();
  }
  if (parsed == null || typeof parsed !== 'object') return defaultLibraryPrefs();
  const candidate = parsed as Partial<LibraryPrefs>;
  if (candidate.version !== LIBRARY_PREFS_VERSION) return defaultLibraryPrefs();
  return {
    version: LIBRARY_PREFS_VERSION,
    viewMode: isViewMode(candidate.viewMode) ? candidate.viewMode : 'grid',
    sortMode: isSortMode(candidate.sortMode) ? candidate.sortMode : 'default',
  };
}

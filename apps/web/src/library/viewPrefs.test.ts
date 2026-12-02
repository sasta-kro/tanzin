// Device-local Library display preferences: defaults for clean devices,
// round trips through storage, and validated fallbacks for untrusted or
// unavailable stored state.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LIBRARY_STORAGE_KEY,
  defaultLibraryPrefs,
  loadLibraryPrefs,
  parseLibraryPrefs,
  saveLibraryPrefs,
} from './viewPrefs';

function writeStored(value: unknown): void {
  window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(value));
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe('library view preferences', () => {
  it('answers the established defaults when nothing is stored', () => {
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
    expect(defaultLibraryPrefs()).toEqual({ version: 1, viewMode: 'grid', sortMode: 'default' });
  });

  it('round trips saved choices through storage', () => {
    saveLibraryPrefs({ version: 1, viewMode: 'list', sortMode: 'updatedAt' });
    expect(loadLibraryPrefs()).toEqual({ version: 1, viewMode: 'list', sortMode: 'updatedAt' });
    expect(JSON.parse(window.localStorage.getItem(LIBRARY_STORAGE_KEY) ?? '')).toEqual({
      version: 1,
      viewMode: 'list',
      sortMode: 'updatedAt',
    });
  });

  it('falls back per field when a stored enum value is unknown', () => {
    writeStored({ version: 1, viewMode: 'timeline', sortMode: 'size' });
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
    writeStored({ version: 1, viewMode: 'list', sortMode: 'size' });
    expect(loadLibraryPrefs()).toEqual({ version: 1, viewMode: 'list', sortMode: 'default' });
    writeStored({ version: 1, viewMode: 'grid', sortMode: 'name' });
    expect(loadLibraryPrefs()).toEqual({ version: 1, viewMode: 'grid', sortMode: 'name' });
  });

  it('resets a foreign document version entirely', () => {
    writeStored({ version: 2, viewMode: 'list', sortMode: 'name' });
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
  });

  it('answers defaults for malformed documents', () => {
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, 'not json');
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, '42');
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, 'null');
    expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
  });

  it('answers defaults when storage itself is unavailable', () => {
    const original = window.localStorage;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    try {
      expect(loadLibraryPrefs()).toEqual(defaultLibraryPrefs());
      expect(() => saveLibraryPrefs({ version: 1, viewMode: 'list', sortMode: 'name' })).not.toThrow();
    } finally {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        value: original,
      });
    }
  });

  it('parses stored documents directly with the same validation', () => {
    expect(parseLibraryPrefs(JSON.stringify({ version: 1, viewMode: 'list', sortMode: 'name' }))).toEqual({
      version: 1,
      viewMode: 'list',
      sortMode: 'name',
    });
    expect(parseLibraryPrefs('[]')).toEqual(defaultLibraryPrefs());
    expect(parseLibraryPrefs(JSON.stringify({ viewMode: 'list' }))).toEqual(defaultLibraryPrefs());
  });
});

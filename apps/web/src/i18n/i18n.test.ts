import { beforeEach, describe, expect, it } from 'vitest';
import i18next from 'i18next';
import { apiErrorMessage } from '../api/queries';
import {
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  changeAppLanguage,
  detectBrowserLanguage,
  isLanguageCode,
  languageResources,
  persistLanguage,
  resolveInitialLanguage,
} from './index';

// Resource parity and i18n behavior. The shared instance initializes on
// import with the jsdom browser profile (English), so each test pins the
// language it exercises.

type ResourceTree = { [key: string]: ResourceTree | string };

function flatten(tree: ResourceTree, prefix = ''): Map<string, string> {
  const flat = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      flat.set(path, value);
    } else {
      for (const [subPath, subValue] of flatten(value, path)) {
        flat.set(subPath, subValue);
      }
    }
  }
  return flat;
}

// Strips the plural category suffix so one/base keys compare across
// languages with different plural rules.
function pluralBase(key: string): string {
  return key.replace(/_(one|few|many|other|zero|two)$/, '');
}

describe('language resources', () => {
  const english = flatten(languageResources.en as unknown as ResourceTree);

  it('carries every English key in Thai, Burmese and Russian', () => {
    for (const code of ['th', 'my', 'ru'] as const) {
      const translated = flatten(languageResources[code] as unknown as ResourceTree);
      const translatedBases = new Set([...translated.keys()].map(pluralBase));
      const missing = [...english.keys()]
        .map(pluralBase)
        .filter((base) => !translatedBases.has(base));
      expect(missing, `${code} missing keys`).toEqual([]);
    }
  });

  it('does not carry keys absent from English', () => {
    for (const code of ['th', 'my', 'ru'] as const) {
      const translated = flatten(languageResources[code] as unknown as ResourceTree);
      const englishBases = new Set([...english.keys()].map(pluralBase));
      const extra = [...translated.keys()].map(pluralBase).filter((base) => !englishBases.has(base));
      expect(extra, `${code} extra keys`).toEqual([]);
    }
  });

  it('translates every non-proper-noun string away from English', () => {
    // Palette names stay Latin by design; everything else must differ.
    const allowedLatin = new Set(['appearance.rose', 'appearance.lavender']);
    for (const code of ['th', 'my', 'ru'] as const) {
      const translated = flatten(languageResources[code] as unknown as ResourceTree);
      const unchanged = [...translated.entries()]
        .filter(([key]) => !allowedLatin.has(key) && !key.startsWith('admin.status.') && !key.startsWith('admin.role.'))
        .filter(([key, value]) => value === english.get(key) && value.trim().length > 0);
      expect(unchanged, `${code} untranslated strings`).toEqual([]);
    }
  });
});

describe('language detection and persistence', () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window.navigator, 'language', { value: 'en-US', configurable: true });
    Object.defineProperty(window.navigator, 'languages', { value: ['en-US'], configurable: true });
  });

  it('accepts only supported codes', () => {
    expect(isLanguageCode('th')).toBe(true);
    expect(isLanguageCode('fr')).toBe(false);
    expect(isLanguageCode('th-TH')).toBe(false);
    expect(isLanguageCode(null)).toBe(false);
  });

  it('detects a supported browser language by primary subtag', () => {
    Object.defineProperty(window.navigator, 'language', { value: 'fr-FR', configurable: true });
    Object.defineProperty(window.navigator, 'languages', { value: ['fr-FR', 'th-TH'], configurable: true });
    expect(detectBrowserLanguage()).toBe('th');
    Object.defineProperty(window.navigator, 'language', { value: 'ru', configurable: true });
    Object.defineProperty(window.navigator, 'languages', { value: ['ru'], configurable: true });
    expect(detectBrowserLanguage()).toBe('ru');
    Object.defineProperty(window.navigator, 'language', { value: 'fr', configurable: true });
    Object.defineProperty(window.navigator, 'languages', { value: ['fr', 'de'], configurable: true });
    expect(detectBrowserLanguage()).toBe(null);
  });

  it('prefers the stored choice over the browser language', () => {
    Object.defineProperty(window.navigator, 'language', { value: 'th-TH', configurable: true });
    Object.defineProperty(window.navigator, 'languages', { value: ['th-TH'], configurable: true });
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'my');
    expect(resolveInitialLanguage()).toBe('my');
  });

  it('falls back to English for an unsupported stored value', () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'fr');
    expect(resolveInitialLanguage()).toBe('en');
  });

  it('persists an explicit switch for the next visit', async () => {
    await changeAppLanguage('ru');
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ru');
    expect(resolveInitialLanguage()).toBe('ru');
    await changeAppLanguage('en');
  });

  it('ignores corrupt storage', () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, '{not json');
    expect(resolveInitialLanguage()).toBe('en');
  });

  it('survives an unavailable store', () => {
    const original = window.localStorage.getItem;
    window.localStorage.getItem = () => {
      throw new Error('blocked');
    };
    expect(resolveInitialLanguage()).toBe('en');
    expect(() => persistLanguage('th')).not.toThrow();
    window.localStorage.getItem = original;
  });
});

describe('translation behavior', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await i18next.changeLanguage('en');
  });

  it('falls back to English when a language misses a key', async () => {
    // A scratch instance with a deliberately incomplete bundle proves the
    // fallback path without mutating the shared resource store.
    const probe = i18next.createInstance();
    await probe.init({
      lng: 'th',
      fallbackLng: 'en',
      resources: {
        en: { translation: { greet: 'Hello', onlyHere: 'English only' } },
        th: { translation: { greet: 'สวัสดี' } },
      },
    });
    expect(probe.t('greet')).toBe('สวัสดี');
    expect(probe.t('onlyHere')).toBe('English only');
    expect(probe.t('missingEverywhere', { defaultValue: 'default text' })).toBe('default text');
  });

  it('falls back to English for an unsupported requested language', async () => {
    await i18next.changeLanguage('fr');
    expect(i18next.t('nav.home')).toBe('Home');
  });

  it('uses Russian plural categories', async () => {
    await i18next.changeLanguage('ru');
    expect(i18next.t('libraryPage.tracks', { count: 1 })).toBe('1 трек');
    expect(i18next.t('libraryPage.tracks', { count: 3 })).toBe('3 трека');
    expect(i18next.t('libraryPage.tracks', { count: 5 })).toBe('5 треков');
    expect(i18next.t('libraryPage.tracks', { count: 21 })).toBe('21 трек');
  });

  it('localizes API failures without displaying the server detail', async () => {
    await i18next.changeLanguage('ru');
    const error = { status: 403, detail: 'Internal server detail' };
    expect(apiErrorMessage(error)).toBe('Доступ запрещён.');
    expect(apiErrorMessage(error, 'errors.administratorRequired')).toBe('Требуются права администратора.');
    expect(apiErrorMessage({ status: 500, detail: error.detail })).toBe(i18next.t('errors.requestFailed'));
  });

  it('uses the single Thai and Burmese plural form', async () => {
    await i18next.changeLanguage('th');
    expect(i18next.t('libraryPage.tracks', { count: 1 })).toBe('1 เพลง');
    expect(i18next.t('libraryPage.tracks', { count: 5 })).toBe('5 เพลง');
    await i18next.changeLanguage('my');
    expect(i18next.t('libraryPage.tracks', { count: 3 })).toContain('၃');
  });

  it('formats interpolated numbers per language', async () => {
    await i18next.changeLanguage('my');
    expect(i18next.t('album.minutes', { count: 42 })).toBe('မိနစ် ၄၂');
    await i18next.changeLanguage('en');
    expect(i18next.t('album.minutes', { count: 42 })).toBe('42 min');
  });

  it('updates the document language on switch', async () => {
    await changeAppLanguage('my');
    expect(document.documentElement.lang).toBe('my');
    await changeAppLanguage('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('renders every supported language and returns to deterministic English', async () => {
    const marks = { en: 'Queue', th: 'คิวเพลง', my: 'ဖွင့်ရမည့်စာရင်း', ru: 'Очередь' } as const;
    for (const code of SUPPORTED_LANGUAGES) {
      await i18next.changeLanguage(code);
      expect(i18next.t('nav.queue')).toBe(marks[code]);
    }
    await i18next.changeLanguage('en');
    expect(i18next.t('nav.queue')).toBe('Queue');
  });
});

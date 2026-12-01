// Interface internationalization. Language resources are bundled per
// language so the app stays same-origin under the content security policy
// and every surface can switch language without a reload or a player
// interruption. English is the fallback and the deterministic test
// language; an explicit choice persists device-locally, and a fresh device
// picks the first supported browser language.

import i18next from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import { en } from './resources/en';
import { th } from './resources/th';
import { my } from './resources/my';
import { ru } from './resources/ru';

export const SUPPORTED_LANGUAGES = ['en', 'th', 'my', 'ru'] as const;
export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number];

export const LANGUAGE_STORAGE_KEY = 'tanzin.language';

export interface LanguageChoice {
  code: LanguageCode;
  // Each language is named in its own script; the names are identical in
  // every resource file and never translated.
  nativeName: string;
}

export const LANGUAGE_CHOICES: LanguageChoice[] = [
  { code: 'en', nativeName: 'English' },
  { code: 'th', nativeName: 'ไทย' },
  { code: 'my', nativeName: 'မြန်မာ' },
  { code: 'ru', nativeName: 'Русский' },
];

export function isLanguageCode(value: unknown): value is LanguageCode {
  return typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

function readStoredLanguage(): LanguageCode | null {
  try {
    const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return isLanguageCode(stored) ? stored : null;
  } catch {
    // Unavailable or blocked storage leaves detection to the browser.
    return null;
  }
}

// The first supported entry of the browser's language list wins, including
// regioned forms like th-TH (matched by primary subtag).
export function detectBrowserLanguage(): LanguageCode | null {
  const candidates =
    typeof navigator !== 'undefined'
      ? [...(navigator.languages ?? []), navigator.language].filter((tag): tag is string => typeof tag === 'string')
      : [];
  for (const tag of candidates) {
    const primary = tag.split('-', 1)[0]?.toLowerCase();
    if (isLanguageCode(primary)) return primary;
  }
  return null;
}

export function resolveInitialLanguage(): LanguageCode {
  return readStoredLanguage() ?? detectBrowserLanguage() ?? 'en';
}

export function persistLanguage(code: LanguageCode): void {
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, code);
  } catch {
    // The current page still uses the chosen language when storage is
    // unavailable; only persistence across visits is lost.
  }
}

// Locale-sensitive interpolation for numbers used inside translated
// strings, so counts render with the script and grouping of the active
// language.
function formatInterpolation(value: unknown, format: unknown, language: unknown): string {
  if (format === 'number' && typeof value === 'number') {
    return new Intl.NumberFormat(typeof language === 'string' && language.length > 0 ? language : 'en').format(value);
  }
  return String(value);
}

void i18next.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    th: { translation: th },
    my: { translation: my },
    ru: { translation: ru },
  },
  lng: resolveInitialLanguage(),
  fallbackLng: 'en',
  supportedLngs: SUPPORTED_LANGUAGES as unknown as string[],
  nonExplicitSupportedLngs: true,
  // React escapes interpolated values, so i18next must not double-escape.
  // The number formatter rides along as the interpolation format callback;
  // the v27 type no longer declares it although the runtime still applies
  // it to {{value, number}} placeholders.
  interpolation: { escapeValue: false, format: formatInterpolation } as { escapeValue: false },
  returnEmptyString: false,
  react: { useSuspense: false },
});

i18next.on('languageChanged', (language) => {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = isLanguageCode(language) ? language : 'en';
  }
});

export default i18next;

// Switches the active language, persists the explicit choice and updates
// the document language. Translated components re-render; the audio element
// lives outside the React tree, so playback never restarts.
export async function changeAppLanguage(code: LanguageCode): Promise<void> {
  await i18next.changeLanguage(code);
  persistLanguage(code);
}

// The active BCP-47 tag for Intl date and number formatting. English is the
// deterministic fallback for a language that resolves to nothing.
export function useUiLocale(): LanguageCode {
  const { i18n } = useTranslation();
  const resolved = i18n.resolvedLanguage ?? i18n.language;
  const primary = resolved?.split('-', 1)[0]?.toLowerCase();
  return isLanguageCode(primary) ? primary : 'en';
}

// Testing seam: the raw resource objects behind the instance.
export const languageResources = { en, th, my, ru } as const;

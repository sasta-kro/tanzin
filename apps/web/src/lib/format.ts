export function formatMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// Spoken form for screen readers on the seek control.
export function spokenTime(ms: number): string {
  return formatMs(ms);
}

// Locale-sensitive helpers. The active interface language is the locale so
// dates, counts and unit strings follow the selected language, not the
// device locale. An unknown tag falls back to English formatting.

function safeLocale(locale: string): string {
  return typeof locale === 'string' && locale.length > 0 ? locale : 'en';
}

export function formatNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(safeLocale(locale)).format(value);
}

// Compact day label for history rows: short month and day number.
export function formatDay(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(safeLocale(locale), { month: 'short', day: 'numeric' });
}

// Full date and time for the admin console surfaces.
export function formatDateTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(safeLocale(locale), { dateStyle: 'medium', timeStyle: 'short' });
}

// Compact seconds unit for history rows, shaped by the locale: "45s",
// "45 с", "45 วิ" and so on.
export function formatSecondsShort(seconds: number, locale: string): string {
  return new Intl.NumberFormat(safeLocale(locale), {
    style: 'unit',
    unit: 'second',
    unitDisplay: 'narrow',
  }).format(seconds);
}

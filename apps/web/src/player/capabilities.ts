// Native playback capability detection. The media delivery decision needs the
// set of source formats this browser can actually decode, so the audio
// element's own canPlayType answers are collected once and sent as the accept
// hint on media requests. Detection runs only in a browser document.

const FORMAT_CANDIDATES: Array<{ suffix: string; types: string[] }> = [
  { suffix: 'mp3', types: ['audio/mpeg'] },
  { suffix: 'flac', types: ['audio/flac', 'audio/x-flac'] },
  { suffix: 'aac', types: ['audio/aac'] },
  { suffix: 'm4a', types: ['audio/mp4', 'audio/x-m4a'] },
  { suffix: 'ogg', types: ['audio/ogg', 'application/ogg'] },
  { suffix: 'opus', types: ['audio/ogg; codecs=opus'] },
  { suffix: 'wav', types: ['audio/wav', 'audio/x-wav'] },
];

let cached: string | null = null;

// supportedSourceFormats returns the comma-separated accept hint for the
// current browser, e.g. "mp3,flac,aac,m4a,ogg". A browser that supports
// nothing (or a non-browser environment) yields the empty string, and the
// server then falls back to its MP3-only baseline.
export function supportedSourceFormats(): string {
  if (cached != null) return cached;
  if (typeof document === 'undefined') {
    return '';
  }
  const probe = document.createElement('audio');
  const playable: string[] = [];
  for (const candidate of FORMAT_CANDIDATES) {
    const supported = candidate.types.some((type) => probe.canPlayType(type) !== '');
    if (supported) {
      playable.push(candidate.suffix);
    }
  }
  cached = playable.join(',');
  return cached;
}

// For tests: clears the memoized capability answer.
export function resetCapabilityCache(): void {
  cached = null;
}

// The browser's own reduced-data request (Network Information API where
// available). It suppresses preloading alongside the Data saver mode.
export function browserReducedData(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}


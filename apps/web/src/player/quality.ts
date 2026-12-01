// Device-local playback quality preference. Quality mode belongs to the
// device, not the account: the same browser keeps its quality choice across
// accounts, and each device may choose differently. Stored values are
// untrusted input and fall back to the Original default.

export type QualityMode = 'original' | 'standard' | 'datasaver';

export const QUALITY_MODES: QualityMode[] = ['original', 'standard', 'datasaver'];

export const QUALITY_STORAGE_KEY = 'tanzin.device.quality';

export function isQualityMode(value: unknown): value is QualityMode {
  return value === 'original' || value === 'standard' || value === 'datasaver';
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadQualityPreference(): QualityMode {
  return readQualityPreference() ?? 'original';
}

// The stored device choice, or null when storage is unavailable or holds no
// valid value. Session resets keep the in-memory choice when this returns
// null, so an unavailable store never wipes a mode the listener just picked.
export function readQualityPreference(): QualityMode | null {
  const store = storage();
  if (store == null) return null;
  try {
    const raw = store.getItem(QUALITY_STORAGE_KEY);
    return isQualityMode(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function saveQualityPreference(mode: QualityMode): void {
  const store = storage();
  if (store == null) return;
  try {
    store.setItem(QUALITY_STORAGE_KEY, mode);
  } catch {
    // Persistence is a hint; playback continues with the in-memory choice.
  }
}

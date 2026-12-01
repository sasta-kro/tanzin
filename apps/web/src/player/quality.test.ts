import { beforeEach, describe, expect, it } from 'vitest';
import {
  QUALITY_MODES,
  QUALITY_STORAGE_KEY,
  isQualityMode,
  loadQualityPreference,
  readQualityPreference,
  saveQualityPreference,
} from './quality';

beforeEach(() => {
  globalThis.localStorage?.clear();
});

describe('device quality preference', () => {
  it('defaults to Original when nothing is stored', () => {
    expect(loadQualityPreference()).toBe('original');
  });

  it('round-trips every mode per device', () => {
    for (const mode of QUALITY_MODES) {
      saveQualityPreference(mode);
      expect(loadQualityPreference()).toBe(mode);
    }
  });

  it('treats stored garbage as the Original default', () => {
    globalThis.localStorage?.setItem(QUALITY_STORAGE_KEY, 'lossless');
    expect(loadQualityPreference()).toBe('original');
    globalThis.localStorage?.setItem(QUALITY_STORAGE_KEY, JSON.stringify({ quality: 'standard' }));
    expect(loadQualityPreference()).toBe('original');
  });

  it('distinguishes an unset store from the default', () => {
    expect(readQualityPreference()).toBeNull();
    saveQualityPreference('standard');
    expect(readQualityPreference()).toBe('standard');
  });

  it('validates unknown values', () => {
    expect(isQualityMode('standard')).toBe(true);
    expect(isQualityMode('high')).toBe(false);
    expect(isQualityMode(null)).toBe(false);
  });

  it('keeps the preference device-scoped and account-independent', () => {
    saveQualityPreference('datasaver');
    // The key carries no account identifier: quality belongs to the device.
    expect(QUALITY_STORAGE_KEY).not.toContain('tanzin.player.');
    expect(loadQualityPreference()).toBe('datasaver');
  });
});

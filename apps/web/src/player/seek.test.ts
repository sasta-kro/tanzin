import { describe, expect, it } from 'vitest';
import { resolveSeekTarget, type SeekableRange } from './seek';

const full: SeekableRange[] = [{ startMs: 0, endMs: 180000 }];

describe('seek target resolution', () => {
  it('allows any position inside a covering range', () => {
    expect(resolveSeekTarget(full, 45000, 180000)).toBe(45000);
    expect(resolveSeekTarget(full, 0, 180000)).toBe(0);
    expect(resolveSeekTarget(full, 180000, 180000)).toBe(180000);
  });

  it('clamps to the duration when it is finite', () => {
    expect(resolveSeekTarget(full, 250000, 180000)).toBe(180000);
  });

  it('handles an unknown duration by staying inside the seekable range', () => {
    expect(resolveSeekTarget(full, 250000, Number.POSITIVE_INFINITY)).toBe(180000);
  });

  it('refuses negative and non-finite requests', () => {
    expect(resolveSeekTarget(full, -5, 180000)).toBeNull();
    expect(resolveSeekTarget(full, Number.NaN, 180000)).toBeNull();
    expect(resolveSeekTarget(full, Number.POSITIVE_INFINITY, 180000)).toBeNull();
  });

  it('lands on the nearest reachable boundary for limited streams', () => {
    const limited: SeekableRange[] = [{ startMs: 0, endMs: 30000 }];
    expect(resolveSeekTarget(limited, 80000, 180000)).toBe(30000);
    const aheadOnly: SeekableRange[] = [{ startMs: 60000, endMs: 90000 }];
    expect(resolveSeekTarget(aheadOnly, 20000, 180000)).toBe(60000);
  });

  it('chooses the closest edge across a gap between playable ranges', () => {
    const ranges = [{ startMs: 0, endMs: 30000 }, { startMs: 60000, endMs: 90000 }];
    expect(resolveSeekTarget(ranges, 44000, 90000)).toBe(30000);
    expect(resolveSeekTarget(ranges, 46000, 90000)).toBe(60000);
  });

  it('answers null for an unseekable stream instead of claiming a jump', () => {
    expect(resolveSeekTarget([], 45000, 180000)).toBeNull();
    expect(resolveSeekTarget([{ startMs: 5000, endMs: 5000 }], 45000, 180000)).toBeNull();
  });
});

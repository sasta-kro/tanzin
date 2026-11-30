import { describe, expect, it } from 'vitest';
import {
  applyPositionSample,
  createOccurrence,
  markReportFailed,
  markReported,
  markSeeked,
  needsDelivery,
  qualifies,
  qualifyingThresholdMs,
} from './playAccumulator';

describe('qualifyingThresholdMs', () => {
  it('uses 30 seconds for long tracks', () => {
    expect(qualifyingThresholdMs(180000)).toBe(30000);
    expect(qualifyingThresholdMs(600000)).toBe(30000);
  });

  it('uses half the duration for short tracks', () => {
    expect(qualifyingThresholdMs(18000)).toBe(9000);
    expect(qualifyingThresholdMs(15000)).toBe(7500);
    expect(qualifyingThresholdMs(15001)).toBe(7500);
  });

  it('falls back to 30 seconds without a duration', () => {
    expect(qualifyingThresholdMs(0)).toBe(30000);
    expect(qualifyingThresholdMs(Number.NaN)).toBe(30000);
  });
});

function shortTrack(): ReturnType<typeof createOccurrence> {
  return createOccurrence('occ-1', 'tr-1', 18000);
}

describe('applyPositionSample', () => {
  it('accumulates small forward deltas while playing', () => {
    let occurrence = shortTrack();
    // The first sample only establishes the baseline.
    ({ occurrence } = applyPositionSample(occurrence, 1000, true));
    expect(occurrence.accumulatedMs).toBe(0);
    ({ occurrence } = applyPositionSample(occurrence, 3000, true));
    expect(occurrence.accumulatedMs).toBe(2000);
    expect(qualifies(occurrence)).toBe(false);
  });

  it('does not accumulate while paused, buffering or preloading', () => {
    let occurrence = shortTrack();
    ({ occurrence } = applyPositionSample(occurrence, 1000, true));
    ({ occurrence } = applyPositionSample(occurrence, 6000, false));
    expect(occurrence.accumulatedMs).toBe(0);
    // Playing again resumes accumulation from the new position.
    ({ occurrence } = applyPositionSample(occurrence, 7000, true));
    expect(occurrence.accumulatedMs).toBe(1000);
  });

  it('treats forward jumps beyond the delta window as seeks', () => {
    let occurrence = shortTrack();
    ({ occurrence } = applyPositionSample(occurrence, 1000, true));
    ({ occurrence } = applyPositionSample(occurrence, 9000, true));
    expect(occurrence.accumulatedMs).toBe(0);
  });

  it('ignores backward jumps', () => {
    let occurrence = shortTrack();
    ({ occurrence } = applyPositionSample(occurrence, 5000, true));
    ({ occurrence } = applyPositionSample(occurrence, 6000, true));
    ({ occurrence } = applyPositionSample(occurrence, 1000, true));
    expect(occurrence.accumulatedMs).toBe(1000);
  });

  it('does not bridge a small announced seek', () => {
    let occurrence = shortTrack();
    ({ occurrence } = applyPositionSample(occurrence, 4000, true));
    ({ occurrence } = applyPositionSample(occurrence, 5000, true));
    // A 1.5 second seek is below the delta window but was announced. Only
    // the jump is excluded; listening resumes from the new position.
    occurrence = markSeeked(occurrence, 6500);
    ({ occurrence } = applyPositionSample(occurrence, 7500, true));
    expect(occurrence.accumulatedMs).toBe(2000);
  });

  it('reports once at the threshold of an 18 second track', () => {
    let occurrence = shortTrack();
    let position = 0;
    ({ occurrence } = applyPositionSample(occurrence, position, true));
    while (!qualifies(occurrence) && position < 30000) {
      position += 1000;
      ({ occurrence } = applyPositionSample(occurrence, position, true));
    }
    expect(occurrence.accumulatedMs).toBe(9000);
    expect(qualifies(occurrence)).toBe(true);
    occurrence = markReported(occurrence);
    expect(qualifies(occurrence)).toBe(false);
    expect(needsDelivery(occurrence)).toBe(false);
  });

  it('keeps qualified occurrences pending delivery after a failed report', () => {
    let occurrence = shortTrack();
    ({ occurrence } = applyPositionSample(occurrence, 5000, true));
    for (let position = 7000; position <= 15000; position += 2000) {
      ({ occurrence } = applyPositionSample(occurrence, position, true));
    }
    expect(qualifies(occurrence)).toBe(true);
    const failed = markReportFailed(occurrence, false);
    expect(needsDelivery(failed)).toBe(true);
    const rejected = markReportFailed(occurrence, true);
    expect(needsDelivery(rejected)).toBe(false);
  });
});

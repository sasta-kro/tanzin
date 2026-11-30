// Pure playback-occurrence accounting. One accumulator tracks one listening
// occurrence (one load of one queue entry) and decides when it qualifies as
// a play event. The controller feeds it media events; no DOM or network
// lives here, so the qualification rules stay deterministic and testable.
//
// Qualification mirrors the server rule exactly: a track qualifies when it
// has actually played for the shorter of 30 seconds or half its duration.
// Paused, buffering, seeking and preloading time never accumulates because
// the controller only reports deltas while audio is producing sound and no
// seek is in flight.

// Deltas wider than this are treated as position jumps (seeks the events
// did not announce, or a reset) instead of listening time.
const DELTA_WINDOW_MS = 2000;
const QUALIFYING_MAX_MS = 30000;

// The shared threshold rule, mirrored by the server's report validation.
// Integer division in whole milliseconds on both sides.
export function qualifyingThresholdMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return QUALIFYING_MAX_MS;
  }
  const half = Math.floor(durationMs / 2);
  return Math.min(half, QUALIFYING_MAX_MS);
}

export interface OccurrenceState {
  occurrenceId: string;
  trackId: string;
  durationMs: number;
  thresholdMs: number;
  accumulatedMs: number;
  reported: boolean;
  // When the last report attempt failed and may be retried.
  failed: boolean;
  failedPermanent: boolean;
  lastPositionMs: number | null;
}

export function createOccurrence(occurrenceId: string, trackId: string, durationMs: number): OccurrenceState {
  return {
    occurrenceId,
    trackId,
    durationMs,
    thresholdMs: qualifyingThresholdMs(durationMs),
    accumulatedMs: 0,
    reported: false,
    failed: false,
    failedPermanent: false,
    lastPositionMs: null,
  };
}

// Applies one playback position sample. Returns the occurrence and the
// listening time this sample contributed (0 unless it counts).
// positionMs is the reported playback position; playing must be true only
// when audio is actually being produced and no seek is in flight.
export function applyPositionSample(
  occurrence: OccurrenceState,
  positionMs: number,
  playing: boolean,
): { occurrence: OccurrenceState; contributedMs: number } {
  const last = occurrence.lastPositionMs;
  const next: OccurrenceState = { ...occurrence, lastPositionMs: positionMs };
  if (!playing || last == null) {
    return { occurrence: next, contributedMs: 0 };
  }
  const delta = positionMs - last;
  // Negative deltas come from backward seeks; wide positive deltas from
  // forward seeks. Neither is listening time.
  if (delta <= 0 || delta > DELTA_WINDOW_MS) {
    return { occurrence: next, contributedMs: 0 };
  }
  next.accumulatedMs = occurrence.accumulatedMs + delta;
  return { occurrence: next, contributedMs: delta };
}

// A seek boundary: the sample after a seek must not bridge the jump, even
// when the jump is small enough to look like a normal delta.
export function markSeeked(occurrence: OccurrenceState, positionMs: number): OccurrenceState {
  return { ...occurrence, lastPositionMs: positionMs };
}

export function qualifies(occurrence: OccurrenceState): boolean {
  return !occurrence.reported && !occurrence.failedPermanent && occurrence.accumulatedMs >= occurrence.thresholdMs;
}

export function markReported(occurrence: OccurrenceState): OccurrenceState {
  return { ...occurrence, reported: true };
}

// A permanent failure (rejected report) drops the occurrence; a transient
// one stays eligible for retries.
export function markReportFailed(occurrence: OccurrenceState, permanent: boolean): OccurrenceState {
  return { ...occurrence, failed: true, failedPermanent: permanent };
}

export function markReportRecovered(occurrence: OccurrenceState): OccurrenceState {
  return { ...occurrence, failed: false };
}

// Occurrences that qualified but have no confirmed report must survive a
// track change so the qualifying listen is still delivered.
export function needsDelivery(occurrence: OccurrenceState): boolean {
  return occurrence.accumulatedMs >= occurrence.thresholdMs && !occurrence.reported && !occurrence.failedPermanent;
}

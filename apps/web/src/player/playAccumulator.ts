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
    lastPositionMs: null,
  };
}

// Applies one playback position sample. Returns the occurrence and the
// listening time this sample contributed (0 unless it counts).
// positionMs is the reported playback position; playing must be true only
// when audio is actually being produced and no seek is in flight, because
// a timeupdate can arrive between the seeking and seeked events.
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
  return !occurrence.reported && occurrence.accumulatedMs >= occurrence.thresholdMs;
}

export function markReported(occurrence: OccurrenceState): OccurrenceState {
  return { ...occurrence, reported: true };
}

// Validates a received occurrence before a linked tab continues it. The
// payload is untrusted input: any malformed field drops the whole value so
// the receiving tab starts a fresh occurrence instead of adopting nonsense.
export function parseOccurrence(value: unknown): OccurrenceState | null {
  if (value == null || typeof value !== 'object') return null;
  const candidate = value as Partial<OccurrenceState>;
  if (typeof candidate.occurrenceId !== 'string' || candidate.occurrenceId.length === 0) return null;
  if (typeof candidate.trackId !== 'string' || candidate.trackId.length === 0) return null;
  if (typeof candidate.durationMs !== 'number' || !Number.isFinite(candidate.durationMs)) return null;
  if (typeof candidate.accumulatedMs !== 'number' || !Number.isFinite(candidate.accumulatedMs) || candidate.accumulatedMs < 0) return null;
  if (typeof candidate.lastPositionMs !== 'number' || !Number.isFinite(candidate.lastPositionMs) || candidate.lastPositionMs < 0) {
    if (candidate.lastPositionMs !== null) return null;
  }
  if (typeof candidate.reported !== 'boolean') return null;
  return {
    occurrenceId: candidate.occurrenceId,
    trackId: candidate.trackId,
    durationMs: candidate.durationMs,
    thresholdMs: typeof candidate.thresholdMs === 'number' && Number.isFinite(candidate.thresholdMs) && candidate.thresholdMs > 0
      ? candidate.thresholdMs
      : qualifyingThresholdMs(candidate.durationMs),
    accumulatedMs: candidate.accumulatedMs,
    reported: candidate.reported,
    lastPositionMs: candidate.lastPositionMs ?? null,
  };
}

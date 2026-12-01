// Pure seek target resolution. A seek may only claim a position the media
// element can actually reach: for a cold converted stream the seekable range
// is empty or lags behind, and for a stream without a known duration the
// element reports Infinity, so the requested position is resolved against
// the element's real seekable ranges instead of being assigned blind.

export interface SeekableRange {
  startMs: number;
  endMs: number;
}

// Resolves the requested position to one the element can actually seek to.
// Returns null when no seekable position approximates the request, which the
// caller answers with the element's actual position instead of a claimed
// jump. The target is clamped into the containing range, or into the edge
// range nearest the request for limited streams.
export function resolveSeekTarget(
  ranges: SeekableRange[],
  requestedMs: number,
  durationMs: number,
): number | null {
  if (!Number.isFinite(requestedMs) || requestedMs < 0) return null;
  const usable = ranges.filter((range) => range.endMs > range.startMs);
  if (usable.length === 0) return null;

  const upperBound = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Number.POSITIVE_INFINITY;
  let target = Math.min(requestedMs, upperBound);
  if (target < 0) target = 0;

  for (const range of usable) {
    if (target >= range.startMs && target <= range.endMs) {
      return target;
    }
  }
  // Outside every range: land on the boundary of the nearest one.
  let nearest = usable[0];
  for (const range of usable) {
    if (Math.abs(target - range.endMs) < Math.abs(target - nearest.endMs)) {
      nearest = range;
    }
    if (Math.abs(target - range.startMs) < Math.abs(target - nearest.startMs)) {
      nearest = range;
    }
  }
  const distanceToEnd = Math.abs(target - nearest.endMs);
  const distanceToStart = Math.abs(target - nearest.startMs);
  return distanceToEnd <= distanceToStart ? nearest.endMs : nearest.startMs;
}

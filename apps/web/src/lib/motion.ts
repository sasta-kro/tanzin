// One-shot reduced-motion reading for scroll and reveal decisions made at
// event time, where a reactive subscription would only capture a stale
// render-time value. Environments without matchMedia, including the test
// DOM, report motion as allowed.
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

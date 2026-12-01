import { useEffect, useState, useSyncExternalStore } from 'react';

function subscribeToViewport(notify: () => void) {
  window.addEventListener('resize', notify);
  return () => window.removeEventListener('resize', notify);
}

export function useViewportWidth(): number {
  return useSyncExternalStore(subscribeToViewport, () => window.innerWidth, () => 0);
}

// Reactive viewport query for layout decisions the components must know
// about in JS (for example, whether a dock control toggles a pane or links
// elsewhere). Environments without matchMedia, including the test DOM,
// simply report the query as unmatched.
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);

  return matches;
}

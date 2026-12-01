(() => {
  const storageKey = 'tanzin.appearance';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const subscribers = new Set();
  const defaults = { palette: 'sakura', mode: 'dark' };

  function readPreferences() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey));
      return {
        palette: saved?.palette === 'lavender' ? 'lavender' : defaults.palette,
        mode: saved?.mode === 'light' || saved?.mode === 'system' ? saved.mode : defaults.mode,
      };
    } catch {
      return defaults;
    }
  }

  let state;

  function setThemeColor() {
    const color = getComputedStyle(root).getPropertyValue('--page').trim();
    if (color) themeColor?.setAttribute('content', color);
  }

  function apply(preferences) {
    const { palette, mode } = preferences;
    const resolvedMode = mode === 'system' ? (system.matches ? 'dark' : 'light') : mode;
    if (state?.palette === palette && state.mode === mode && state.resolvedMode === resolvedMode) return;
    state = Object.freeze({ palette, mode, resolvedMode });
    root.dataset.palette = palette;
    root.dataset.mode = resolvedMode;
    setThemeColor();
    subscribers.forEach((notify) => notify());
  }

  apply(readPreferences());
  document.addEventListener('DOMContentLoaded', setThemeColor, { once: true });
  system.addEventListener('change', () => apply(state));
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey || event.key === null) apply(readPreferences());
  });

  window.tanzinAppearance = {
    getSnapshot: () => state,
    subscribe(notify) {
      subscribers.add(notify);
      return () => subscribers.delete(notify);
    },
    setPreference(update) {
      const { palette, mode } = { ...state, ...update };
      apply({ palette, mode });
      try {
        window.localStorage.setItem(storageKey, JSON.stringify({ palette, mode }));
      } catch {
        // The current page can still change appearance when storage is unavailable.
      }
    },
  };
})();

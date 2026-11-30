import { useSyncExternalStore } from 'react';
import { MoonIcon, SunIcon } from '../shell/icons';

type Palette = 'sakura' | 'lavender';
type Mode = 'system' | 'light' | 'dark';

interface Preferences {
  palette: Palette;
  mode: Mode;
}

interface Appearance extends Preferences {
  resolvedMode: 'light' | 'dark';
}

declare global {
  interface Window {
    tanzinAppearance: {
      getSnapshot: () => Appearance;
      subscribe: (notify: () => void) => () => void;
      setPreference: (update: Partial<Preferences>) => void;
    };
  }
}

function useAppearance() {
  const { subscribe, getSnapshot } = window.tanzinAppearance;
  return useSyncExternalStore(subscribe, getSnapshot);
}

const palettes: { value: Palette; label: string; description: string }[] = [
  { value: 'sakura', label: 'Sakura', description: 'Cherry pink and muted gold' },
  { value: 'lavender', label: 'Lavender', description: 'Soft purple and buttercream' },
];
const modes: { value: Mode; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function AppearanceSettings() {
  const { palette, mode } = useAppearance();
  const { setPreference } = window.tanzinAppearance;

  return (
    <div className="space-y-7">
      <fieldset>
        <legend className="mb-3 font-semibold">Color theme</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {palettes.map(({ value, label, description }) => (
            <label key={value} className="palette-option" data-swatch={value}>
              <input
                type="radio"
                name="theme-palette"
                checked={palette === value}
                onChange={() => setPreference({ palette: value })}
              />
              <span className="palette-sample" aria-hidden="true"><span /></span>
              <span className="min-w-0">
                <span className="block font-semibold">{label}</span>
                <span className="block text-sm text-paper-dim">{description}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-3 font-semibold">Display mode</legend>
        <div className="flex flex-wrap gap-2">
          {modes.map(({ value, label }) => (
            <label key={value} className="mode-option">
              <input
                type="radio"
                name="theme-mode"
                checked={mode === value}
                onChange={() => setPreference({ mode: value })}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

export function AppearanceToggle() {
  const { resolvedMode } = useAppearance();
  const nextMode = resolvedMode === 'dark' ? 'light' : 'dark';
  const label = nextMode === 'light' ? 'Light mode' : 'Dark mode';

  return (
    <button
      type="button"
      className="shell-tool"
      onClick={() => window.tanzinAppearance.setPreference({ mode: nextMode })}
    >
      {nextMode === 'light' ? <SunIcon size={17} /> : <MoonIcon size={17} />}
      {label}
    </button>
  );
}

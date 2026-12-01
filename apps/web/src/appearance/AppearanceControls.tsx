import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { MoonIcon, SunIcon } from '../shell/icons';
import { Tooltip } from '../components/Tooltip';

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

const palettes: { value: Palette; labelKey: string; descriptionKey: string }[] = [
  { value: 'sakura', labelKey: 'appearance.rose', descriptionKey: 'appearance.roseDesc' },
  { value: 'lavender', labelKey: 'appearance.lavender', descriptionKey: 'appearance.lavenderDesc' },
];
const modes: { value: Mode; labelKey: string }[] = [
  { value: 'system', labelKey: 'appearance.system' },
  { value: 'light', labelKey: 'appearance.light' },
  { value: 'dark', labelKey: 'appearance.dark' },
];

export function AppearanceSettings() {
  const { t } = useTranslation();
  const { palette, mode } = useAppearance();
  const { setPreference } = window.tanzinAppearance;

  return (
    <div className="space-y-7">
      <fieldset>
        <legend className="mb-3 font-semibold">{t('appearance.paletteLegend')}</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {palettes.map(({ value, labelKey, descriptionKey }) => (
            <label key={value} className="palette-option" data-swatch={value}>
              <input
                type="radio"
                name="theme-palette"
                checked={palette === value}
                onChange={() => setPreference({ palette: value })}
              />
              <span className="palette-sample" aria-hidden="true"><span /></span>
              <span className="min-w-0">
                <span className="block font-semibold">{t(labelKey)}</span>
                <span className="block text-sm text-paper-dim">{t(descriptionKey)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-3 font-semibold">{t('appearance.modeLegend')}</legend>
        <div className="flex flex-wrap gap-2">
          {modes.map(({ value, labelKey }) => (
            <label key={value} className="mode-option">
              <input
                type="radio"
                name="theme-mode"
                checked={mode === value}
                onChange={() => setPreference({ mode: value })}
              />
              {t(labelKey)}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

// The mode toggle keeps its translated accessible name in both the expanded
// sidebar and the collapsed icon rail, where the shared tooltip carries the
// hidden label.
export function AppearanceToggle({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useTranslation();
  const { resolvedMode } = useAppearance();
  const nextMode = resolvedMode === 'dark' ? 'light' : 'dark';
  const label = nextMode === 'light' ? t('appearance.lightMode') : t('appearance.darkMode');

  const button = (
    <button
      type="button"
      className="shell-tool"
      aria-label={label}
      onClick={() => window.tanzinAppearance.setPreference({ mode: nextMode })}
    >
      {nextMode === 'light' ? <SunIcon size={18} /> : <MoonIcon size={18} />}
      <span className="sidebar-label">{label}</span>
    </button>
  );
  return collapsed ? <Tooltip label={label}>{button}</Tooltip> : button;
}

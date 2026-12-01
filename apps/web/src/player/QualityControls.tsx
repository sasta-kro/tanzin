import { useTranslation } from 'react-i18next';
import { player } from './controller';
import { playerStore } from './store';
import type { QualityMode } from './quality';

const QUALITY_OPTIONS: Array<{ value: QualityMode; labelKey: string; descriptionKey: string }> = [
  { value: 'original', labelKey: 'quality.original', descriptionKey: 'quality.originalDesc' },
  { value: 'standard', labelKey: 'quality.standard', descriptionKey: 'quality.standardDesc' },
  { value: 'datasaver', labelKey: 'quality.datasaver', descriptionKey: 'quality.datasaverDesc' },
];

// Playback quality, selected per device. Changing it while a track plays
// reloads that track from the matching source without restarting the listen.
export function QualitySettings() {
  const { t } = useTranslation();
  const quality = playerStore((state) => state.quality);

  return (
    <fieldset>
      <legend className="mb-3 font-semibold">{t('quality.legend')}</legend>
      <div className="grid gap-3 sm:grid-cols-3" data-testid="quality-settings">
        {QUALITY_OPTIONS.map(({ value, labelKey, descriptionKey }) => (
          <label key={value} className="palette-option" data-testid={`quality-${value}`}>
            <input
              type="radio"
              name="playback-quality"
              checked={quality === value}
              onChange={() => player.setQuality(value)}
            />
            <span className="min-w-0">
              <span className="block font-semibold">{t(labelKey)}</span>
              <span className="block text-sm text-paper-dim">{t(descriptionKey)}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

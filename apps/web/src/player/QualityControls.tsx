import { player } from './controller';
import { playerStore } from './store';
import type { QualityMode } from './quality';

const QUALITY_OPTIONS: Array<{ value: QualityMode; label: string; description: string }> = [
  { value: 'original', label: 'Original', description: 'Source format and quality. The device default.' },
  { value: 'standard', label: 'Standard', description: 'Around 128 kbps. Sources within the ceiling stream untouched.' },
  { value: 'datasaver', label: 'Data saver', description: 'Around 64 kbps. Next-track buffering stays off.' },
];

// Playback quality, selected per device. Changing it while a track plays
// reloads that track from the matching source without restarting the listen.
export function QualitySettings() {
  const quality = playerStore((state) => state.quality);

  return (
    <fieldset>
      <legend className="mb-3 font-semibold">Playback quality</legend>
      <div className="grid gap-3 sm:grid-cols-3" data-testid="quality-settings">
        {QUALITY_OPTIONS.map(({ value, label, description }) => (
          <label key={value} className="palette-option" data-testid={`quality-${value}`}>
            <input
              type="radio"
              name="playback-quality"
              checked={quality === value}
              onChange={() => player.setQuality(value)}
            />
            <span className="min-w-0">
              <span className="block font-semibold">{label}</span>
              <span className="block text-sm text-paper-dim">{description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

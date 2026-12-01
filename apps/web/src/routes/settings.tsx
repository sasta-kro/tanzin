import { AppearanceSettings } from '../appearance/AppearanceControls';
import { QualitySettings } from '../player/QualityControls';

export function SettingsPage() {
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="display text-4xl">Settings</h1>
      <section className="panel space-y-5 p-4 sm:p-6" aria-labelledby="playback-heading">
        <h2 id="playback-heading" className="text-xl font-semibold">Playback</h2>
        <QualitySettings />
      </section>
      <section className="panel space-y-5 p-4 sm:p-6" aria-labelledby="appearance-heading">
        <h2 id="appearance-heading" className="text-xl font-semibold">Appearance</h2>
        <AppearanceSettings />
      </section>
    </div>
  );
}

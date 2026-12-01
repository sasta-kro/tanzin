import { useTranslation } from 'react-i18next';
import { AppearanceSettings } from '../appearance/AppearanceControls';
import { QualitySettings } from '../player/QualityControls';
import { LanguageSettings } from '../i18n/LanguagePicker';

export function SettingsPage() {
  const { t } = useTranslation();
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h1 className="display text-4xl">{t('settings.title')}</h1>
      <section className="panel space-y-5 p-4 sm:p-6" aria-labelledby="playback-heading">
        <h2 id="playback-heading" className="text-xl font-semibold">{t('settings.playback')}</h2>
        <QualitySettings />
      </section>
      <section className="panel space-y-5 p-4 sm:p-6" aria-labelledby="language-heading">
        <h2 id="language-heading" className="text-xl font-semibold">{t('settings.language')}</h2>
        <LanguageSettings />
      </section>
      <section className="panel space-y-5 p-4 sm:p-6" aria-labelledby="appearance-heading">
        <h2 id="appearance-heading" className="text-xl font-semibold">{t('settings.appearance')}</h2>
        <AppearanceSettings />
      </section>
    </div>
  );
}

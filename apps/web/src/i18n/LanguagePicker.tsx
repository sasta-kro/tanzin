import { useTranslation } from 'react-i18next';
import { LANGUAGE_CHOICES, changeAppLanguage, type LanguageCode } from './index';

// Shared selection control. The explicit choice applies immediately,
// persists device-locally and updates the document language without a
// reload, so the picker also works before sign-in.

export function LanguageSelect({ labelKey }: { labelKey: string }) {
  const { t, i18n } = useTranslation();
  const active = i18n.resolvedLanguage ?? i18n.language;
  return (
    <div>
      <label className="field-label" htmlFor="ui-language">
        {t(labelKey)}
      </label>
      <select
        id="ui-language"
        className="field-input"
        data-testid="language-select"
        value={active}
        onChange={(event) => {
          const code = event.target.value;
          if ((LANGUAGE_CHOICES.some((choice) => choice.code === code))) {
            void changeAppLanguage(code as LanguageCode);
          }
        }}
      >
        {LANGUAGE_CHOICES.map(({ code, nativeName }) => (
          <option key={code} value={code} lang={code}>
            {nativeName}
          </option>
        ))}
      </select>
    </div>
  );
}

// Settings surface: a keyboard-operable radio group beside the appearance
// and playback choices.
export function LanguageSettings() {
  const { t, i18n } = useTranslation();
  const active = i18n.resolvedLanguage ?? i18n.language;
  return (
    <fieldset>
      <legend className="mb-3 font-semibold">{t('settings.language')}</legend>
      <div className="grid gap-3 sm:grid-cols-2" data-testid="language-settings">
        {LANGUAGE_CHOICES.map(({ code, nativeName }) => (
          <label key={code} className="palette-option" data-testid={`language-${code}`}>
            <input
              type="radio"
              name="ui-language"
              value={code}
              checked={active === code}
              onChange={() => void changeAppLanguage(code)}
            />
            <span className="min-w-0">
              <span className="block font-semibold" lang={code}>
                {nativeName}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

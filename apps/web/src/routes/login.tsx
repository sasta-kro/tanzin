import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { signIn } from '../session/session';
import { BrandGlyph } from '../components/icons';
import { LanguageSelect } from '../i18n/LanguagePicker';

const REASON_KEYS: Record<string, string> = {
  required: 'login.reasonRequired',
  expired: 'login.reasonExpired',
  signedout: 'login.reasonSignedout',
};

export function LoginPage({ reason }: { reason?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reasonKey = reason != null ? REASON_KEYS[reason] : undefined;
  const reasonText = reasonKey != null ? t(reasonKey) : t('login.intro');

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3">
          <BrandGlyph size={44} />
          <p className="wordmark text-3xl text-paper">Tanzin</p>
        </div>
        <div className="panel p-6">
          <h1 className="display mb-1 text-xl text-paper">{t('login.heading')}</h1>
          <p className="mb-5 text-sm text-paper-dim">{reasonText}</p>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              setBusy(true);
              setError(null);
              void signIn(username.trim(), password).then((outcome) => {
                setBusy(false);
                if (outcome.ok) {
                  void navigate({ to: '/' });
                } else {
                  setError(outcome.message ?? t('errors.requestFailed'));
                }
              });
            }}
          >
            <div>
              <label className="field-label" htmlFor="login-username">
                {t('login.accountName')}
              </label>
              <input
                id="login-username"
                className="field-input"
                data-testid="login-username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="login-password">
                {t('login.password')}
              </label>
              <input
                id="login-password"
                className="field-input"
                data-testid="login-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {error != null ? (
              <p className="text-sm text-clay-400" role="alert" data-testid="login-error">
                {error}
              </p>
            ) : null}
            <button type="submit" className="btn btn-brass w-full justify-center" disabled={busy} data-testid="login-submit">
              {busy ? t('login.submitting') : t('login.submit')}
            </button>
          </form>
          <div className="mt-5">
            <LanguageSelect labelKey="login.languageLabel" />
          </div>
        </div>
        <p className="mt-4 text-center text-sm text-paper-dim">
          {t('login.invitedLead')}{' '}
          <Link to="/redeem" className="font-semibold text-brass-300 hover:underline" data-testid="to-redeem">
            {t('login.redeemLink')}
          </Link>
        </p>
      </div>
    </div>
  );
}

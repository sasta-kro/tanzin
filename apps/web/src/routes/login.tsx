import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { signIn } from '../session/session';
import { BrandGlyph } from '../components/icons';

const REASONS: Record<string, string> = {
  required: 'Sign in to reach the catalog.',
  expired: 'The session ended. Sign in again to continue.',
  signedout: 'Signed out. Sign in again to continue.',
};

export function LoginPage({ reason }: { reason?: string }) {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3">
          <BrandGlyph size={44} />
          <p className="wordmark text-3xl text-paper">Tanzin</p>
          <p className="overline">Private music for approved listeners</p>
        </div>
        <div className="panel p-6">
          <h1 className="display mb-1 text-xl text-paper">Sign in</h1>
          <p className="mb-5 text-sm text-paper-dim">
            {reason != null && REASONS[reason] != null ? REASONS[reason] : 'Use the account name and password issued with the invitation.'}
          </p>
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
                  setError(outcome.message ?? 'Sign-in failed.');
                }
              });
            }}
          >
            <div>
              <label className="field-label" htmlFor="login-username">
                Account name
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
                Password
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
              {busy ? 'Signing in' : 'Sign in'}
            </button>
          </form>
        </div>
        <p className="mt-4 text-center text-sm text-paper-dim">
          Invited to Tanzin?{' '}
          <Link to="/redeem" className="font-semibold text-brass-300 hover:underline" data-testid="to-redeem">
            Redeem an invitation
          </Link>
        </p>
      </div>
    </div>
  );
}

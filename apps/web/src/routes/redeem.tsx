import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { redeemAccountInvitation } from '../session/session';
import { BrandGlyph } from '../components/icons';

// Invitation redemption. The token is typed or pasted, lives only in this
// component's memory, is never mirrored into the URL, storage or referrer,
// and is wiped from the form once used.
export function RedeemPage() {
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [activated, setActivated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (activated != null) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-sm panel p-6 text-center">
          <div className="mb-4 flex justify-center">
            <BrandGlyph size={40} />
          </div>
          <h1 className="display text-xl text-paper">Access activated</h1>
          <p className="mt-2 text-sm text-paper-dim" data-testid="redeem-success">
            The account {activated} is approved. Sign in to start listening.
          </p>
          <Link to="/login" className="btn btn-brass mt-6 w-full justify-center" data-testid="to-login">
            Sign in
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3">
          <BrandGlyph size={44} />
          <p className="wordmark text-3xl text-paper">Tanzin</p>
          <p className="overline">Invitation redemption</p>
        </div>
        <div className="panel p-6">
          <h1 className="display mb-1 text-xl text-paper">Redeem an invitation</h1>
          <p className="mb-5 text-sm text-paper-dim">
            Enter the one-time invitation token with the account name and password prepared for the new listener. The
            token is used once and stays out of links, logs and browser storage.
          </p>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              setBusy(true);
              setError(null);
              void redeemAccountInvitation(token.trim(), username.trim(), password).then((outcome) => {
                setBusy(false);
                if (outcome.ok) {
                  setToken('');
                  setPassword('');
                  setActivated(username.trim());
                  setUsername('');
                } else {
                  setError(outcome.message ?? 'Redemption failed.');
                }
              });
            }}
          >
            <div>
              <label className="field-label" htmlFor="redeem-token">
                Invitation token
              </label>
              <input
                id="redeem-token"
                className="field-input font-mono text-xs"
                data-testid="redeem-token"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="redeem-username">
                Account name
              </label>
              <input
                id="redeem-username"
                className="field-input"
                data-testid="redeem-username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="redeem-password">
                Password
              </label>
              <input
                id="redeem-password"
                className="field-input"
                data-testid="redeem-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {error != null ? (
              <p className="text-sm text-clay-400" role="alert" data-testid="redeem-error">
                {error}
              </p>
            ) : null}
            <button type="submit" className="btn btn-brass w-full justify-center" disabled={busy} data-testid="redeem-submit">
              {busy ? 'Redeeming' : 'Activate access'}
            </button>
          </form>
        </div>
        <p className="mt-4 text-center text-sm text-paper-dim">
          Already approved?{' '}
          <Link to="/login" className="font-semibold text-brass-300 hover:underline" data-testid="to-login">
            Sign in
          </Link>
        </p>
      </div>
    </div>
  );
}

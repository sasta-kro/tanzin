// Session boundary for the browser app. The query cache holds the single
// source of truth for the authenticated account; login, logout and account
// switches scrub every account-scoped client state: queries, the player and
// the device-local persistence namespace.

import type { QueryClient } from '@tanstack/react-query';
import { login, logout, onUnauthorized, redeemInvitation } from '../api';
import { apiErrorMessage, meQuery } from '../api/queries';
import { player } from '../player/controller';
import { clearAllSnapshots } from '../player/persistence';

let sharedQueryClient: QueryClient | null = null;

export function bindSessionClient(queryClient: QueryClient): void {
  sharedQueryClient = queryClient;
}

function requireClient(): QueryClient {
  if (sharedQueryClient == null) {
    throw new Error('session client is not bound');
  }
  return sharedQueryClient;
}

// Catalog and search results belong to the signed-in account's view of the
// shared catalog; identity responses are separate. Everything else is kept.
function clearAccountQueries(): void {
  requireClient().removeQueries({ predicate: (query) => query.queryKey[0] === 'catalog' || query.queryKey[0] === 'search' });
}

export interface Outcome {
  ok: boolean;
  message: string | null;
}

export async function signIn(username: string, password: string): Promise<Outcome> {
  const { data, error, response } = await login({ body: { username, password } });
  if (response?.status === 401) {
    return { ok: false, message: 'The username or password is not valid, or the account is not approved.' };
  }
  if (response?.status === 429) {
    return { ok: false, message: 'Too many sign-in attempts. Wait a moment and try again.' };
  }
  if (error != null) {
    return { ok: false, message: apiErrorMessage(error) };
  }
  const user = data?.user;
  if (user == null) {
    return { ok: false, message: 'Sign-in did not return an account.' };
  }
  const client = requireClient();
  client.setQueryData(meQuery().queryKey, user);
  prepareAccountScope(user.id);
  return { ok: true, message: null };
}

// After an account binds to this device: drop any foreign state from a
// previous session and restore that account's own player snapshot without
// autoplaying.
function prepareAccountScope(accountId: string): void {
  clearAccountQueries();
  const previous = player.boundAccountId();
  if (previous !== accountId) {
    player.resetForAccountChange(previous);
    player.restoreForAccount(accountId);
  }
}

export async function signOut(): Promise<void> {
  const client = requireClient();
  const user = client.getQueryData(meQuery().queryKey);
  try {
    await logout();
  } catch {
    // The server session is best-effort here; local state clears regardless
    // so no client state survives a failed logout.
  }
  player.resetForAccountChange(user?.id ?? null);
  // Snapshots for every account on this device are cleared on sign-out so an
  // unattended device keeps no per-account playback state.
  clearAllSnapshots();
  client.clear();
}

export async function redeemAccountInvitation(token: string, username: string, password: string): Promise<Outcome> {
  const { error, response } = await redeemInvitation({ body: { token, username, password } });
  if (response?.status === 400) {
    return { ok: false, message: 'Fill in the invitation token, the invited username and the password.' };
  }
  if (response?.status === 401) {
    return { ok: false, message: 'The password does not match the invited account. The invitation stays unused.' };
  }
  if (response?.status === 404) {
    return { ok: false, message: 'This invitation token is not recognized.' };
  }
  if (response?.status === 409) {
    return { ok: false, message: 'This invitation can no longer be redeemed. It may have expired, been revoked or already been used.' };
  }
  if (response?.status === 429) {
    return { ok: false, message: 'Too many redemption attempts. Wait a moment and try again.' };
  }
  if (error != null) {
    return { ok: false, message: apiErrorMessage(error) };
  }
  return { ok: true, message: null };
}

// Recovery hook: any API response with 401 announces the lost session.
// Playback stops, cached account queries clear, and the identity flips to
// signed-out so the shell can route to the sign-in view.
export function installUnauthorizedRecovery(): () => void {
  return onUnauthorized(() => {
    const client = requireClient();
    const hadUser = client.getQueryData(meQuery().queryKey) != null;
    player.handleSessionLost();
    clearAccountQueries();
    if (hadUser) {
      client.setQueryData(meQuery().queryKey, null);
    }
  });
}

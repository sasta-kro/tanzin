// Session boundary for the browser app. The query cache holds the single
// source of truth for the authenticated account; login, logout and account
// switches scrub every account-scoped client state: queries, the player and
// the device-local persistence namespace.

import type { QueryClient } from '@tanstack/react-query';
import { useMutation } from '@tanstack/react-query';
import { isCredentialCheckResponse, login, logout, onUnauthorized, redeemInvitation, type UnauthorizedInfo } from '../api';
import { apiErrorMessage, meQuery } from '../api/queries';
import i18n from '../i18n';
import { player } from '../player/controller';
import { clearAllSnapshots } from '../player/persistence';
import { clearRecentSelections } from './recentSelections';
import { clearRecentSearches } from './recentSearches';

let sharedQueryClient: QueryClient | null = null;

// Binds the shared client and returns it for tests and diagnostics.
export function bindSessionClient(queryClient: QueryClient): QueryClient {
  sharedQueryClient = queryClient;
  return queryClient;
}

function requireClient(): QueryClient {
  if (sharedQueryClient == null) {
    throw new Error('session client is not bound');
  }
  return sharedQueryClient;
}

// Catalog, search, personal library and admin reads belong to the signed-in
// account; identity responses are separate. Everything else is kept.
// Recent searches and result selections join the scrub: they are device
// memory bound to the signed-in account, so an account switch or a lost
// session must forget them together with the account's cached views.
function clearAccountQueries(): void {
  const scoped = new Set(['catalog', 'search', 'library', 'admin']);
  requireClient().removeQueries({ predicate: (query) => scoped.has(String(query.queryKey[0])) });
  clearRecentSearches();
  clearRecentSelections();
}

export interface Outcome {
  ok: boolean;
  message: string | null;
}

export async function signIn(username: string, password: string): Promise<Outcome> {
  const { data, error, response } = await login({ body: { username, password } });
  if (response?.status === 401) {
    return { ok: false, message: i18n.t('errors.invalidCredentials') };
  }
  if (response?.status === 429) {
    return { ok: false, message: i18n.t('errors.signInRateLimited') };
  }
  if (error != null) {
    return { ok: false, message: apiErrorMessage(error) };
  }
  const user = data?.user;
  if (user == null) {
    return { ok: false, message: i18n.t('errors.signInNoAccount') };
  }
  const client = requireClient();
  client.setQueryData(meQuery().queryKey, user);
  prepareAccountScope(user.id);
  return { ok: true, message: null };
}

// After an account binds to this device: drop any foreign state from a
// previous session and restore that account's own player snapshot without
// autoplaying. The same account rebinding after a lost session revives the
// cross-tab coordination that the session loss had stopped.
function prepareAccountScope(accountId: string): void {
  clearAccountQueries();
  const previous = player.boundAccountId();
  if (previous !== accountId) {
    player.resetForAccountChange(previous);
    player.restoreForAccount(accountId);
  } else {
    player.restartLinkSession(accountId);
  }
}

// Signs out. The server is authoritative: only a confirmed revocation or an
// already-gone session clears client state. Any other failure keeps the
// session and device state intact and reports a retryable error.
export async function signOut(): Promise<void> {
  const client = requireClient();
  let outcome;
  try {
    outcome = await logout();
  } catch {
    // A network failure leaves the server session untouched.
    throw new Error(i18n.t('errors.signOutFailed'));
  }
  const status = outcome.response?.status;
  if (status !== 204 && status !== 401) {
    throw new Error(i18n.t('errors.signOutFailed'));
  }
  const user = client.getQueryData(meQuery().queryKey);
  player.resetForAccountChange(user?.id ?? null);
  // Snapshots for every account on this device are cleared on sign-out so an
  // unattended device keeps no per-account playback state.
  clearAllSnapshots();
  // The identity flips to signed-out instead of emptying the cache: an
  // emptied cache does not notify the mounted identity observer, so the
  // shell would keep rendering the signed-in surface. Account-scoped caches
  // go with it; the identity read re-fetches on the next sign-in.
  client.removeQueries({ predicate: (query) => String(query.queryKey[0]) !== 'me' });
  clearRecentSearches();
  clearRecentSelections();
  signOutWasIntentional = true;
  client.setQueryData(meQuery().queryKey, null);
}

// True when the current signed-out state came from an explicit sign-out, so
// the shell routes to the plain sign-in view rather than the session-loss
// message. Consumed by the identity watcher.
let signOutWasIntentional = false;

export function consumeIntentionalSignOut(): boolean {
  const intentional = signOutWasIntentional;
  signOutWasIntentional = false;
  return intentional;
}

// One shared mutation feeds the desktop and mobile sign-out controls so both
// surfaces show the same pending and error state.
export function useSignOut() {
  return useMutation({
    mutationFn: () => signOut(),
    onSettled: () => {
      // Sign-out success clears the whole cache; failures keep queries.
    },
  });
}

export async function redeemAccountInvitation(token: string, username: string, password: string): Promise<Outcome> {
  const { error, response } = await redeemInvitation({ body: { token, username, password } });
  if (response?.status === 400) {
    return { ok: false, message: i18n.t('errors.redeemIncomplete') };
  }
  if (response?.status === 401) {
    return { ok: false, message: i18n.t('errors.redeemPasswordMismatch') };
  }
  if (response?.status === 404) {
    return { ok: false, message: i18n.t('errors.redeemUnknownToken') };
  }
  if (response?.status === 409) {
    return { ok: false, message: i18n.t('errors.redeemUnusable') };
  }
  if (response?.status === 429) {
    return { ok: false, message: i18n.t('errors.redeemRateLimited') };
  }
  if (error != null) {
    return { ok: false, message: apiErrorMessage(error) };
  }
  return { ok: true, message: null };
}

// Recovery hook: a 401 from any account-scoped request announces a possibly
// lost session. The identity endpoint itself revalidates with the current
// cookie before anything is dropped, so a stale 401 from a request that
// raced a newer sign-in cannot evict the fresh session, and a 401 from the
// identity request cannot re-trigger its own revalidation. The refetch never
// cancels an in-flight identity check: a cancelled result would be discarded
// and the revalidation would loop.
export function installUnauthorizedRecovery(): () => void {
  return onUnauthorized((info) => {
    void revalidateSession(info);
  });
}

let sessionRevalidation: Promise<void> | null = null;

async function revalidateSession(info: UnauthorizedInfo): Promise<void> {
  const client = requireClient();
  if (isCredentialCheckResponse(info)) return;
  if (client.getQueryData(meQuery().queryKey) == null) return;
  sessionRevalidation ??= (async () => {
    try {
      await client.refetchQueries({ queryKey: meQuery().queryKey, exact: true }, { cancelRefetch: false });
    } catch {
      // A failed revalidation keeps the current identity; the next 401
      // re-arms the check.
    } finally {
      sessionRevalidation = null;
    }
    if (client.getQueryData(meQuery().queryKey) == null) {
      player.handleSessionLost();
      clearAccountQueries();
    }
  })();
  return sessionRevalidation;
}

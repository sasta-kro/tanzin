import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

// The api module is mocked with canned HTTP outcomes for the session flows;
// everything not replaced (isCredentialCheckResponse) stays real.
const apiMocks = vi.hoisted(() => ({
  login: vi.fn(),
  logout: vi.fn(),
  redeemInvitation: vi.fn(),
  unauthorizedListeners: new Set<(info: { status: number; url: string }) => void>(),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    login: apiMocks.login,
    logout: apiMocks.logout,
    redeemInvitation: apiMocks.redeemInvitation,
    onUnauthorized: (listener: (info: { status: number; url: string }) => void) => {
      apiMocks.unauthorizedListeners.add(listener);
      return () => apiMocks.unauthorizedListeners.delete(listener);
    },
  };
});

import { bindSessionClient, consumeIntentionalSignOut, installUnauthorizedRecovery, signOut } from './session';
import { commitRecentSearch, getRecentSearches } from './recentSearches';
import { clearAllSnapshots, playerStorageKey, saveSnapshot } from '../player/persistence';
import { playTracks, type TrackMeta } from '../player/queue';

const tideglass: TrackMeta = {
  id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
  album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
};

function snapshotFor(accountId: string) {
  return {
    version: 1 as const,
    accountId,
    entries: playTracks(
      { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off' as const, shuffle: false },
      [tideglass],
      0,
    ).entries,
    order: [] as string[],
    naturalOrder: [] as string[],
    currentUid: null,
    repeat: 'off' as const,
    shuffle: false,
    positionMs: 0,
    volume: 1,
    muted: false,
    savedAt: '',
  };
}

function okLogout(status: number) {
  apiMocks.logout.mockResolvedValue({ data: undefined, error: undefined, response: { status } });
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.unauthorizedListeners.clear();
  localStorage.clear();
});

describe('signOut', () => {
  it('clears identity, queries and device snapshots on a confirmed 204', async () => {
    okLogout(204);
    const client = bindSessionClient(new QueryClient());
    client.setQueryData(['me'], { id: 'acct-1', username: 'alice', displayName: 'Alice', role: 'listener' });
    client.setQueryData(['catalog', 'albums'], [{ id: 'al-a' }]);
    saveSnapshot('acct-1', snapshotFor('acct-1'));

    await expect(signOut()).resolves.toBeUndefined();
    // The identity flips to signed-out rather than disappearing, so the
    // mounted shell observer sees the change and routes to sign-in.
    expect(client.getQueryData(['me'])).toBeNull();
    expect(client.getQueryData(['catalog', 'albums'])).toBeUndefined();
    expect(localStorage.getItem(playerStorageKey('acct-1'))).toBeNull();
  });

  it('marks an explicit sign-out so the shell routes to the plain sign-in view', async () => {
    okLogout(204);
    const client = bindSessionClient(new QueryClient());
    client.setQueryData(['me'], { id: 'acct-1', username: 'alice', displayName: 'Alice', role: 'listener' });

    await expect(signOut()).resolves.toBeUndefined();
    expect(consumeIntentionalSignOut()).toBe(true);
    expect(consumeIntentionalSignOut()).toBe(false);
  });

  it('clears the recent searches of every account with the session', async () => {
    okLogout(204);
    const client = bindSessionClient(new QueryClient());
    client.setQueryData(['me'], { id: 'acct-1', username: 'alice', displayName: 'Alice', role: 'listener' });
    commitRecentSearch('acct-1', 'aurora');
    commitRecentSearch('acct-2', 'evening');

    await expect(signOut()).resolves.toBeUndefined();
    expect(getRecentSearches('acct-1')).toEqual([]);
    expect(getRecentSearches('acct-2')).toEqual([]);
  });

  it('treats an already-signed-out 401 as completion', async () => {
    okLogout(401);
    bindSessionClient(new QueryClient());
    await expect(signOut()).resolves.toBeUndefined();
  });

  it('keeps state and reports a retryable failure on other statuses', async () => {
    okLogout(500);
    const client = bindSessionClient(new QueryClient());
    client.setQueryData(['me'], { id: 'acct-1', username: 'alice', displayName: 'Alice', role: 'listener' });
    saveSnapshot('acct-1', snapshotFor('acct-1'));

    await expect(signOut()).rejects.toThrow('Sign-out failed');
    expect(client.getQueryData(['me'])).not.toBeNull();
    expect(localStorage.getItem(playerStorageKey('acct-1'))).not.toBeNull();
  });

  it('keeps state on a network failure', async () => {
    apiMocks.logout.mockRejectedValue(new TypeError('network down'));
    bindSessionClient(new QueryClient());
    await expect(signOut()).rejects.toThrow('Sign-out failed');
  });
});

describe('unauthorized recovery', () => {
  it('revalidates the identity instead of evicting it directly', async () => {
    const client = bindSessionClient(new QueryClient());
    const refetch = vi.spyOn(client, 'refetchQueries').mockResolvedValue(undefined);
    client.setQueryData(['me'], { id: 'acct-1' });

    const dispose = installUnauthorizedRecovery();
    for (const listener of apiMocks.unauthorizedListeners) {
      listener({ status: 401, url: 'http://localhost:18080/api/v1/search?q=x' });
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(refetch).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['me'], exact: true }),
      expect.objectContaining({ cancelRefetch: false }),
    );
    // The stale response never flips the identity itself; a fresh session
    // survives because only the revalidation outcome can clear it.
    expect(client.getQueryData(['me'])).not.toBeNull();
    dispose();
  });

  it('revalidates only once per burst and pauses after a confirmed loss', async () => {
    const client = bindSessionClient(new QueryClient());
    client.setQueryData(['me'], { id: 'acct-1' });
    let calls = 0;
    const refetch = vi.spyOn(client, 'refetchQueries').mockImplementation(async () => {
      calls += 1;
      // The revalidation confirms the loss.
      client.setQueryData(['me'], null);
      return undefined as never;
    });

    const dispose = installUnauthorizedRecovery();
    const listeners = [...apiMocks.unauthorizedListeners];
    listeners[0]({ status: 401, url: 'http://localhost:18080/api/v1/search?q=a' });
    listeners[0]({ status: 401, url: 'http://localhost:18080/api/v1/search?q=b' });
    await sessionRevalidationForTest();
    expect(calls).toBe(1);
    dispose();
    void refetch;
  });
});

// The revalidation promise is module-private; flush it through a macrotask.
function sessionRevalidationForTest(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('credential-check responses', () => {
  it('never announce session loss', async () => {
    const { isCredentialCheckResponse } = await import('../api/index');
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/auth/login' })).toBe(true);
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/invitations/redeem' })).toBe(true);
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/me' })).toBe(true);
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/search?q=x' })).toBe(false);
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/me/sessions' })).toBe(false);
    expect(isCredentialCheckResponse({ status: 401, url: 'http://localhost:18080/api/v1/media/tracks/example' })).toBe(false);
  });
});

afterEach(() => {
  clearAllSnapshots();
});

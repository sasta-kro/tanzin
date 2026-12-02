// Recent committed catalog searches, held in device memory only. The list
// is never persisted, so a reload already forgets it, and the session
// lifecycle calls clearRecentSearches() on sign-out, session loss and
// account switches. Entries are keyed by account id so a late commit that
// races a switch cannot leak one account's searches into another's list.

import { useSyncExternalStore } from 'react';

const MAX_RECENT_SEARCHES = 8;

const recentByAccount = new Map<string, string[]>();
const listeners = new Set<() => void>();
const snapshotCache = new Map<string, { version: number; entries: string[] }>();
let version = 0;

// The same folding the playlist name matcher uses, so "Justin" and
// "justin" stay one entry and the URL keeps the latest committed spelling.
export function foldRecentQuery(query: string): string {
  return query.trim().normalize('NFC').toLowerCase();
}

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The snapshot per account is cached until the next change, so repeated
// reads between commits return the same array identity.
export function getRecentSearches(accountId: string): string[] {
  const cached = snapshotCache.get(accountId);
  if (cached != null && cached.version === version) return cached.entries;
  const entries = [...(recentByAccount.get(accountId) ?? [])];
  snapshotCache.set(accountId, { version, entries });
  return entries;
}

const EMPTY: string[] = [];

export function useRecentSearches(accountId: string | null): string[] {
  return useSyncExternalStore(subscribe, () => (accountId != null ? getRecentSearches(accountId) : EMPTY));
}

// Records one committed search (a query that reached the URL, not a
// keystroke). Duplicate folded queries move to the front with the newest
// spelling. A query that extends the current newest entry is the same
// typing run committed in debounce steps, so it replaces that entry
// instead of stacking keystroke fragments.
export function commitRecentSearch(accountId: string, query: string): void {
  const trimmed = query.trim();
  const folded = foldRecentQuery(trimmed);
  if (folded.length === 0) return;
  const previous = recentByAccount.get(accountId) ?? [];
  const top = previous[0];
  const extendsTop = top != null && foldRecentQuery(top) !== folded && folded.startsWith(foldRecentQuery(top));
  const withoutMatch = previous.filter((entry) => foldRecentQuery(entry) !== folded);
  const next = extendsTop && withoutMatch.length > 0
    ? [trimmed, ...withoutMatch.slice(1)]
    : [trimmed, ...withoutMatch];
  recentByAccount.set(accountId, next.slice(0, MAX_RECENT_SEARCHES));
  emit();
}

export function removeRecentSearch(accountId: string, query: string): void {
  const folded = foldRecentQuery(query);
  const previous = recentByAccount.get(accountId) ?? [];
  const next = previous.filter((entry) => foldRecentQuery(entry) !== folded);
  if (next.length === previous.length) return;
  recentByAccount.set(accountId, next);
  emit();
}

// Clears every account's entries. The session lifecycle drops
// account-scoped state wholesale, so it never needs to name an account.
export function clearRecentSearches(): void {
  if (recentByAccount.size === 0) return;
  recentByAccount.clear();
  emit();
}

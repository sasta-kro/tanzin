// Recent results the listener explicitly opened from search: tracks, albums,
// artists and owned playlists. Like the recent searches, the list lives in
// device memory only, is never persisted, and the session lifecycle calls
// clearRecentSelections() on sign-out, session loss and account switches.
// Entries are keyed by account id so a late record that races a switch
// cannot leak one account's history into another's list. Only an explicit
// selection records an entry: results that merely rendered never do.

import { useSyncExternalStore } from 'react';

export type RecentSelectionKind = 'track' | 'album' | 'artist' | 'playlist';

// A display snapshot taken at selection time. Reopening navigates to the
// destination route, which fetches its own current data; the snapshot only
// labels the row, so a renamed or deleted destination still opens a valid
// page.
export interface RecentSelection {
  kind: RecentSelectionKind;
  id: string;
  title: string;
  // Album or artist name for track and album selections.
  artist?: string;
  // Owned playlist entry count at selection time.
  trackCount?: number;
}

const MAX_RECENT_SELECTIONS = 8;

const selectionsByAccount = new Map<string, RecentSelection[]>();
const listeners = new Set<() => void>();
const EMPTY: RecentSelection[] = [];

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRecentSelections(accountId: string): RecentSelection[] {
  return selectionsByAccount.get(accountId) ?? EMPTY;
}

export function useRecentSelections(accountId: string | null): RecentSelection[] {
  return useSyncExternalStore(subscribe, () => (accountId != null ? getRecentSelections(accountId) : EMPTY));
}

function selectionKey(selection: Pick<RecentSelection, 'kind' | 'id'>): string {
  return `${selection.kind}:${selection.id}`;
}

// Records one opened result. A matching kind and id moves to the front and
// refreshes the display snapshot; the same id under a different kind stays
// its own entry, because a track and its album are distinct destinations.
export function recordRecentSelection(accountId: string, selection: RecentSelection): void {
  if (selection.id.trim().length === 0 || selection.title.trim().length === 0) return;
  const previous = selectionsByAccount.get(accountId) ?? [];
  const key = selectionKey(selection);
  const next = [selection, ...previous.filter((entry) => selectionKey(entry) !== key)];
  selectionsByAccount.set(accountId, next.slice(0, MAX_RECENT_SELECTIONS));
  emit();
}

export function removeRecentSelection(accountId: string, selection: Pick<RecentSelection, 'kind' | 'id'>): void {
  const key = selectionKey(selection);
  const previous = selectionsByAccount.get(accountId) ?? [];
  const next = previous.filter((entry) => selectionKey(entry) !== key);
  if (next.length === previous.length) return;
  selectionsByAccount.set(accountId, next);
  emit();
}

// Clears every account's entries. The session lifecycle drops
// account-scoped state wholesale, so it never needs to name an account.
export function clearRecentSelections(): void {
  if (selectionsByAccount.size === 0) return;
  selectionsByAccount.clear();
  emit();
}

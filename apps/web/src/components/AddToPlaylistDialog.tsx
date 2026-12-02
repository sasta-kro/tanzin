import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { useTranslation } from 'react-i18next';
import { getPlaylist, type PlaylistDetail } from '../api';
import { apiErrorMessage, meQuery, playlistDetailQuery, playlistListQuery } from '../api/queries';
import { usePlaylistEdits } from '../library/playlists';
import { matchPlaylistsByName, playlistAncestorChain } from '../library/organization';
import type { PlaylistSummary, Track } from '../api/client/types.gen';
import { CloseIcon, LibraryIcon } from './icons';
import { SkeletonRows } from './states';

interface AddToPlaylistState {
  // The track waiting for a destination, or null while the chooser is
  // closed. Every surface opens the same chooser instead of mounting one,
  // so no track row ever initializes its own dialog or playlist query.
  track: Track | null;
  open: (track: Track) => void;
  close: () => void;
}

export const addToPlaylistStore = create<AddToPlaylistState>((set) => ({
  track: null,
  open: (track) => set({ track }),
  close: () => set({ track: null }),
}));

type DestinationRow = { playlist: PlaylistSummary; ancestors: PlaylistSummary[] };

// The observed destination state the append decision builds on. A missing
// playlist is a delivered answer (the server reports gone playlists), so it
// stays distinct from a lookup that failed outright.
type LookupState =
  | { kind: 'loading' }
  | { kind: 'ready'; detail: PlaylistDetail }
  | { kind: 'missing' }
  | { kind: 'failed'; message: string };

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'added' }
  | { kind: 'failed'; conflict: boolean; message: string };

// Compact destination rows reusing the finder's naming conventions: the
// playlist name, its parent chain so duplicate names stay distinguishable,
// and the current track count.
function DestinationRows({ rows, onChoose }: { rows: DestinationRow[]; onChoose: (playlist: PlaylistSummary) => void }) {
  const { t } = useTranslation();
  return (
    <ul className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5" data-testid="add-to-playlist-options">
      {rows.map(({ playlist, ancestors }) => (
        <li key={playlist.id}>
          <button
            type="button"
            className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-left text-sm text-paper-dim transition hover:bg-white/5 hover:text-paper"
            data-testid="add-to-playlist-option"
            data-playlist-id={playlist.id}
            onClick={() => onChoose(playlist)}
          >
            <span className="min-w-0 break-words font-medium text-paper">{playlist.name}</span>
            {ancestors.length > 0 ? (
              <span className="min-w-0 text-xs text-paper-faint [overflow-wrap:anywhere]">
                {t('libraryPage.playlistFinderNestedIn', { chain: ancestors.map((ancestor) => ancestor.name).join(', ') })}
              </span>
            ) : null}
            <span className="text-xs text-paper-faint">{t('playlist.tracks', { count: playlist.trackCount })}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function PlaylistChoices({ onChoose }: { onChoose: (playlist: PlaylistSummary) => void }) {
  const { t } = useTranslation();
  const list = useQuery(playlistListQuery());
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');

  const rows = useMemo<DestinationRow[] | null>(() => {
    const playlists = list.data;
    if (playlists == null) return null;
    const matches = matchPlaylistsByName(playlists, query);
    if (matches != null) return matches;
    return playlists.map((playlist) => ({ playlist, ancestors: playlistAncestorChain(playlists, playlist) }));
  }, [list.data, query]);

  const clear = () => {
    setQuery('');
    inputRef.current?.focus();
  };

  // Enter picks the first visible row, like the Library finder opens its
  // first match. Escape clears the field first and closes the chooser only
  // when the field is already empty; the panel-level handler never sees the
  // clearing press.
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      const first = rows?.[0];
      if (first != null) onChoose(first.playlist);
      return;
    }
    if (event.key === 'Escape' && query.length > 0) {
      event.stopPropagation();
      clear();
    }
  };

  if (list.isPending) {
    return (
      <div className="mt-3" data-testid="add-to-playlist-loading">
        <SkeletonRows count={3} />
      </div>
    );
  }

  if (list.isError) {
    return (
      <div className="mt-3" data-testid="add-to-playlist-list-error">
        <p className="text-sm text-paper-dim" role="status">{list.error.message}</p>
        <button type="button" className="btn btn-ghost mt-3 px-3 py-1 text-xs" onClick={() => void list.refetch()}>
          {t('common.tryAgain')}
        </button>
      </div>
    );
  }

  if (list.data.length === 0) {
    return (
      <div className="mt-4 space-y-2" data-testid="add-to-playlist-empty">
        <p className="text-sm text-paper-dim">{t('addToPlaylist.empty')}</p>
        <p className="text-xs text-paper-faint">{t('addToPlaylist.emptyHint')}</p>
        <Link to="/library" className="btn btn-ghost mt-1 gap-2 px-3 py-1.5 text-xs" data-testid="add-to-playlist-open-library">
          <LibraryIcon size={14} />
          {t('addToPlaylist.openLibrary')}
        </Link>
      </div>
    );
  }

  return (
    <div className="mt-3 flex min-h-0 flex-1 flex-col">
      <div className="flex gap-2">
        <input
          ref={inputRef}
          className="field-input min-w-0 flex-1"
          type="text"
          autoComplete="off"
          data-testid="add-to-playlist-search"
          placeholder={t('libraryPage.playlistFinderPlaceholder')}
          aria-label={t('libraryPage.playlistFinderPlaceholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="btn btn-ghost shrink-0 px-3 py-1.5"
          aria-label={t('libraryPage.playlistFinderClear')}
          data-testid="add-to-playlist-search-clear"
          disabled={query.length === 0}
          onClick={clear}
        >
          {t('common.close')}
        </button>
      </div>
      {rows == null || rows.length === 0 ? (
        <div className="mt-3 space-y-1" data-testid="add-to-playlist-no-matches">
          <p className="text-sm text-paper-dim [overflow-wrap:anywhere]" role="status">
            {t('libraryPage.playlistFinderNoMatches', { query: query.trim() })}
          </p>
          <p className="text-xs text-paper-faint">{t('libraryPage.playlistFinderNoMatchesHint')}</p>
        </div>
      ) : (
        <DestinationRows rows={rows} onChoose={onChoose} />
      )}
    </div>
  );
}

function DestinationConfirm({
  destination,
  track,
  onBack,
  onDone,
}: {
  destination: PlaylistSummary;
  track: Track;
  onBack: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { setTracks } = usePlaylistEdits(destination.id);
  const list = useQuery(playlistListQuery());
  const [lookup, setLookup] = useState<LookupState>({ kind: 'loading' });
  const [submit, setSubmit] = useState<SubmitState>({ kind: 'idle' });
  const lookupInFlight = useRef(false);
  const submitInFlight = useRef(false);

  const currentAccountId = useCallback(
    () => queryClient.getQueryData(meQuery().queryKey)?.id ?? null,
    [queryClient],
  );

  // Every lookup reads the destination fresh: the append decision and its
  // revision describe the list the listener is about to extend, not an
  // older cached view. The answer lands in the shared account-scoped cache
  // under the ordinary detail key. A completion for an account other than
  // the one that started the lookup is dropped, so a pending prerequisite
  // can never decide anything in the next session.
  const runLookup = useCallback(() => {
    if (lookupInFlight.current) return;
    lookupInFlight.current = true;
    setLookup({ kind: 'loading' });
    setSubmit({ kind: 'idle' });
    const accountId = currentAccountId();
    void queryClient
      .fetchQuery({
        queryKey: playlistDetailQuery(destination.id).queryKey,
        queryFn: async ({ signal }) => {
          const { data, error, response } = await getPlaylist({ path: { id: destination.id }, signal });
          if (response?.status === 404) return null;
          if (error != null) throw new Error(apiErrorMessage(error));
          return data ?? null;
        },
        staleTime: 0,
      })
      .then((detail) => {
        if (currentAccountId() !== accountId) return;
        setLookup(detail == null ? { kind: 'missing' } : { kind: 'ready', detail });
      })
      .catch((error: unknown) => {
        if (currentAccountId() !== accountId) return;
        setLookup({
          kind: 'failed',
          message: error instanceof Error && error.message.length > 0 ? error.message : t('errors.requestFailed'),
        });
      })
      .finally(() => {
        lookupInFlight.current = false;
      });
  }, [currentAccountId, destination.id, queryClient, t]);

  useEffect(() => {
    runLookup();
  }, [runLookup]);

  const submitAppend = () => {
    if (lookup.kind !== 'ready' || submitInFlight.current) return;
    submitInFlight.current = true;
    setSubmit({ kind: 'pending' });
    const accountId = currentAccountId();
    // The observed order travels whole: existing entries, duplicates
    // included, keep their positions and the track joins at the end.
    const trackIds = [...lookup.detail.tracks.map((entry) => entry.id), track.id];
    void setTracks
      .mutateAsync({ trackIds, revision: lookup.detail.revision })
      .then((outcome) => {
        if (currentAccountId() !== accountId) return;
        if (outcome.ok) {
          setSubmit({ kind: 'added' });
        } else {
          setSubmit({ kind: 'failed', conflict: outcome.conflict, message: outcome.message });
        }
      })
      .catch(() => {
        if (currentAccountId() !== accountId) return;
        setSubmit({ kind: 'failed', conflict: false, message: t('errors.playlistChangeFailed') });
      })
      .finally(() => {
        submitInFlight.current = false;
      });
  };

  // A conflict means another writer won: refresh the destination first and
  // let the next decision be explicit, never an automatic re-append.
  const reloadDestination = () => {
    runLookup();
  };

  const present = lookup.kind === 'ready' && lookup.detail.tracks.some((entry) => entry.id === track.id);
  const ancestors =
    list.data != null ? playlistAncestorChain(list.data, destination) : [];
  const contextText =
    ancestors.length > 0
      ? t('libraryPage.playlistFinderNestedIn', { chain: ancestors.map((ancestor) => ancestor.name).join(', ') })
      : null;

  return (
    <div className="mt-3 flex min-h-0 flex-1 flex-col" data-testid="add-to-playlist-confirm">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm text-paper-dim">
        <span className="min-w-0 break-words font-semibold text-paper" data-testid="add-to-playlist-destination">
          {destination.name}
        </span>
        {contextText != null ? <span className="min-w-0 text-xs text-paper-faint">{contextText}</span> : null}
      </p>

      {lookup.kind === 'loading' ? (
        <div className="mt-3" data-testid="add-to-playlist-lookup-loading">
          <SkeletonRows count={2} />
        </div>
      ) : lookup.kind === 'missing' ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-paper-dim" role="status" data-testid="add-to-playlist-missing">
            {t('addToPlaylist.missing')}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-xs"
              data-testid="add-to-playlist-back-to-list"
              onClick={() => {
                // The choice list still shows the vanished row; refresh it
                // so returning cannot offer the same dead destination.
                void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
                onBack();
              }}
            >
              {t('addToPlaylist.backToList')}
            </button>
          </div>
        </div>
      ) : lookup.kind === 'failed' ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-paper-dim" role="status" data-testid="add-to-playlist-error">
            {lookup.message}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-xs" data-testid="add-to-playlist-retry-lookup" onClick={runLookup}>
              {t('common.tryAgain')}
            </button>
            <button type="button" className="btn btn-ghost px-3 py-1.5 text-xs" data-testid="add-to-playlist-back-to-list" onClick={onBack}>
              {t('addToPlaylist.backToList')}
            </button>
          </div>
        </div>
      ) : submit.kind === 'added' ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-paper-dim" role="status" data-testid="add-to-playlist-added">
            {t('addToPlaylist.added', { title: track.title, name: destination.name })}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-brass px-4 py-1.5 text-xs" data-testid="add-to-playlist-done" onClick={onDone}>
              {t('common.done')}
            </button>
          </div>
        </div>
      ) : (
        <>
          {present ? (
            <p className="mt-3 text-sm text-paper-dim" role="status" data-testid="add-to-playlist-present">
              {t('addToPlaylist.alreadyPresent', { title: track.title, name: destination.name })}
            </p>
          ) : null}
          {submit.kind === 'failed' ? (
            <p className="mt-3 text-xs text-clay-400 [overflow-wrap:anywhere]" role="status" data-testid="add-to-playlist-error">
              {submit.message}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-brass px-4 py-1.5 text-xs"
              data-testid="add-to-playlist-add"
              disabled={submit.kind === 'pending'}
              onClick={submitAppend}
            >
              {submit.kind === 'pending' ? t('common.loading') : present ? t('addToPlaylist.addAgain') : t('common.add')}
            </button>
            {submit.kind === 'failed' && submit.conflict ? (
              <button type="button" className="btn btn-ghost px-3 py-1.5 text-xs" data-testid="add-to-playlist-reload" onClick={reloadDestination}>
                {t('addToPlaylist.reload')}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-xs"
              data-testid="add-to-playlist-back"
              disabled={submit.kind === 'pending'}
              onClick={onBack}
            >
              {t('addToPlaylist.back')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// The one add-to-playlist chooser. Mounted once at the shell, opened from
// any track surface, and dismissed outright when the signed-in account
// changes while it is open, so no stale completion can act for the next
// session. Playback, queue and route stay untouched: the chooser only
// reads the playlist cache and writes through the ordinary edit path.
export function AddToPlaylistDialog() {
  const { t } = useTranslation();
  const track = addToPlaylistStore((state) => state.track);
  const close = addToPlaylistStore((state) => state.close);
  const identity = useQuery(meQuery());
  const [destination, setDestination] = useState<PlaylistSummary | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openedAccountIdRef = useRef<{ set: boolean; id: string | null }>({ set: false, id: null });

  const headingId = 'add-to-playlist-heading';

  // A closed chooser forgets its whole session: the picked destination and
  // the account binding reset, so the next open starts from the choice
  // list bound to the account that opened it.
  useEffect(() => {
    if (track == null) {
      setDestination(null);
      openedAccountIdRef.current = { set: false, id: null };
    }
  }, [track]);

  // Bound to the account that opened it. A sign-out, session loss or
  // account switch while open dismisses the chooser; the shell unmounts it
  // entirely on a lost session.
  useEffect(() => {
    if (track == null) return;
    const accountId = identity.data?.id ?? null;
    if (!openedAccountIdRef.current.set) {
      openedAccountIdRef.current = { set: true, id: accountId };
      return;
    }
    if (accountId !== openedAccountIdRef.current.id) close();
  }, [identity.data, track, close]);

  useEffect(() => {
    // Each open cycle captures the trigger and hands focus back when the
    // chooser closes, or to the main region when that control left the
    // page in the meantime.
    if (track == null) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const opener = returnFocusRef.current;
      if (opener != null && opener.isConnected) {
        opener.focus({ preventScroll: true });
        return;
      }
      const main = document.querySelector('main');
      if (main instanceof HTMLElement && !main.contains(document.activeElement)) {
        main.setAttribute('tabindex', '-1');
        main.focus({ preventScroll: true });
      }
    };
  }, [track]);

  // Keyboard entry starts on the dialog surface; the search field follows
  // one Tab away while choosing.
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [track, destination]);

  if (track == null) return null;

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    // Keep focus inside the chooser while it is the only open surface.
    const focusable = panelRef.current?.querySelectorAll<HTMLElement>('button, input, a[href]');
    if (focusable == null || focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center sm:p-4"
      data-testid="add-to-playlist-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-label={t('addToPlaylist.regionLabel')}
        tabIndex={-1}
        className="panel flex max-h-[calc(100dvh-1.5rem)] w-full max-w-md flex-col p-4 sm:p-5"
        data-testid="add-to-playlist-dialog"
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id={headingId} className="display min-w-0 break-words text-lg text-paper" data-testid="add-to-playlist-heading">
            {t('addToPlaylist.heading')}
          </h2>
          <button
            type="button"
            className="icon-btn shrink-0"
            aria-label={t('common.close')}
            data-testid="add-to-playlist-close"
            onClick={close}
          >
            <CloseIcon size={16} />
          </button>
        </div>
        {destination == null ? (
          <PlaylistChoices onChoose={setDestination} />
        ) : (
          <DestinationConfirm destination={destination} track={track} onBack={() => setDestination(null)} onDone={close} />
        )}
      </div>
    </div>,
    document.body,
  );
}

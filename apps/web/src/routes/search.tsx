import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { historyPagesQuery, likedTracksQuery, meQuery, playlistListQuery, searchQuery } from '../api/queries';
import type { Album, Artist, PlaylistSummary, Track } from '../api/client/types.gen';
import { matchPlaylistsByName } from '../library/organization';
import { AlbumCard, ArtistCard, PlaylistSummaryRow, RecentSelectionRow } from '../components/cards';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import { CloseIcon, HistoryIcon, SearchIcon } from '../components/icons';
import {
  clearRecentSearches,
  commitRecentSearch,
  foldRecentQuery,
  removeRecentSearch,
  useRecentSearches,
} from '../session/recentSearches';
import {
  clearRecentSelections,
  recordRecentSelection,
  removeRecentSelection,
  useRecentSelections,
  type RecentSelection,
} from '../session/recentSelections';

const DEBOUNCE_MS = 300;

// The start page shows a bounded slice of each personal section; the full
// lists stay on their own pages.
const START_TRACK_LIMIT = 6;

export const SEARCH_TYPE_FILTERS = ['tracks', 'albums', 'artists', 'playlists'] as const;
export type SearchTypeFilter = (typeof SEARCH_TYPE_FILTERS)[number];

export function isSearchTypeFilter(value: unknown): value is SearchTypeFilter {
  return typeof value === 'string' && (SEARCH_TYPE_FILTERS as readonly string[]).includes(value);
}

const FILTER_LABEL_KEYS: Record<SearchTypeFilter, string> = {
  tracks: 'search.tracks',
  albums: 'search.albums',
  artists: 'search.artists',
  playlists: 'search.playlists',
};

const FILTER_MATCHING_KEYS: Record<SearchTypeFilter, string> = {
  tracks: 'search.matchingTracks',
  albums: 'search.matchingAlbums',
  artists: 'search.matchingArtists',
  playlists: 'search.matchingPlaylists',
};

export function SearchPage({
  initialQuery,
  initialType,
}: {
  initialQuery: string;
  initialType: SearchTypeFilter | null;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const identity = useQuery(meQuery());
  const accountId = identity.data?.id ?? null;
  const [draft, setDraft] = useState<{ baseQuery: string; text: string } | null>(null);
  const draftText = draft?.baseQuery === initialQuery ? draft.text : null;
  const text = draftText ?? initialQuery;
  const showStartPage = text.trim().length === 0;
  const typingCommit = useRef<{
    accountId: string;
    query: string;
    replaceQuery?: string;
  } | null>(null);
  const query = initialQuery.trim();

  useEffect(() => {
    setDraft(null);
  }, [initialQuery]);

  const registerTypedQuery = (next: string) => {
    const previous = typingCommit.current;
    const extendsQuery = previous?.accountId === accountId
      && previous.query === query
      && foldRecentQuery(next).startsWith(foldRecentQuery(query));
    typingCommit.current = accountId != null && next.length > 0
      ? { accountId, query: next, replaceQuery: extendsQuery ? query : undefined }
      : null;
  };

  // Debounced URL sync keeps results linkable without a request per keypress.
  // The active filter rides along so typing never drops it; clearing the
  // field drops both and returns to the recent-searches view.
  useEffect(() => {
    if (draftText == null || draftText.trim() === query) return;
    const timer = window.setTimeout(() => {
      const trimmed = draftText.trim();
      registerTypedQuery(trimmed);
      void navigate({
        to: '/search',
        search:
          trimmed.length > 0
            ? { q: trimmed, ...(initialType != null ? { type: initialType } : {}) }
            : {},
        replace: true,
      });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftText, query, initialType, navigate, accountId]);

  // A committed search is a query that reached the URL, so the debounce has
  // already coalesced the keystrokes. Typing alone never feeds the recent
  // list, and a commit without a bound account is dropped.
  useEffect(() => {
    const pending = typingCommit.current;
    const fromField = pending?.accountId === accountId && pending.query === query;
    if (!fromField) typingCommit.current = null;
    if (accountId == null || query.length === 0) return;
    commitRecentSearch(accountId, query, fromField ? pending.replaceQuery : undefined);
  }, [accountId, query]);

  const activeFilter: SearchTypeFilter | 'all' = initialType ?? 'all';

  // Filter switches are URL navigation, not new reads: both sources stay
  // cached under their own keys, so the request count never changes.
  const setFilter = (filter: SearchTypeFilter | null) => {
    const next = text.trim();
    if (next !== query) registerTypedQuery(next);
    void navigate({
      to: '/search',
      search: {
        ...(next.length > 0 ? { q: next } : {}),
        ...(filter != null ? { type: filter } : {}),
      },
    });
  };

  const runRecentSearch = (recent: string) => {
    typingCommit.current = null;
    setDraft(null);
    void navigate({ to: '/search', search: { q: recent } });
  };

  const results = useQuery({ ...searchQuery(query), enabled: query.length > 0 });
  const ownedPlaylists = useQuery({ ...playlistListQuery(), enabled: query.length > 0 });
  const playlistMatches = useMemo(
    () => (ownedPlaylists.data != null ? matchPlaylistsByName(ownedPlaylists.data, query) : null),
    [ownedPlaylists.data, query],
  );
  const matches = playlistMatches ?? [];

  const recents = useRecentSearches(accountId);
  const selections = useRecentSelections(accountId);

  // The personal start-page sections only read while the field is blank; a
  // committed query keeps the page on results and pauses the reads.
  const history = useInfiniteQuery({ ...historyPagesQuery(), enabled: showStartPage });
  const liked = useQuery({ ...likedTracksQuery(), enabled: showStartPage });
  const recentTracks = useMemo(() => {
    const termsByTrackId = new Map<string, string>();
    for (const { track } of history.data?.pages.flat() ?? []) {
      if (termsByTrackId.has(track.id)) continue;
      termsByTrackId.set(track.id, track.title.trim().slice(0, 100));
      if (termsByTrackId.size === START_TRACK_LIMIT) break;
    }
    return { ids: [...termsByTrackId.keys()], terms: [...new Set(termsByTrackId.values())].filter(Boolean) };
  }, [history.data]);
  // Navidrome can still return a missing track by ID. Search excludes those
  // records, so validate the bounded shelf against the searchable catalog.
  const recentPlayed = useQueries({
    queries: recentTracks.terms.map((term) => ({ ...searchQuery(term), enabled: showStartPage, retry: false })),
    combine: (entries) => {
      const available = new Map(entries.flatMap(({ data }) => data?.tracks.map((track) => [track.id, track] as const) ?? []));
      const tracks = recentTracks.ids.map((id) => available.get(id)).filter((track) => track != null);
      return { tracks, isPending: entries.some((entry) => entry.isPending) };
    },
  });
  const likedSlice = useMemo(() => (liked.data ?? []).slice(0, START_TRACK_LIMIT), [liked.data]);

  // Selections record the destination the listener opened from the result
  // list. The artist and album references inside a track row, and the play
  // controls, are incidental activity and never record their own entries.
  const recordSelection = (selection: RecentSelection) => {
    if (accountId != null) recordRecentSelection(accountId, selection);
  };
  const recordTrackSelection = (track: Track) =>
    recordSelection({ kind: 'track', id: track.id, title: track.title, artist: track.artist });
  const recordAlbumSelection = (album: Album) =>
    recordSelection({ kind: 'album', id: album.id, title: album.name, artist: album.artist });
  const recordArtistSelection = (artist: Artist) =>
    recordSelection({ kind: 'artist', id: artist.id, title: artist.name });
  const recordPlaylistSelection = (playlist: PlaylistSummary) =>
    recordSelection({ kind: 'playlist', id: playlist.id, title: playlist.name, trackCount: playlist.trackCount });

  const renderPlaylistMatches = () => (
    <section aria-label={t('search.matchingPlaylists')} data-testid="search-playlist-matches">
      <SectionHeader title={t('search.playlists')} />
      <ul className="space-y-1">
        {matches.map(({ playlist, ancestors }) => (
          <li key={playlist.id}>
            <PlaylistSummaryRow
              playlist={playlist}
              showIcon
              context={
                ancestors.length > 0
                  ? t('libraryPage.playlistFinderNestedIn', {
                      chain: ancestors.map((ancestor) => ancestor.name).join(', '),
                    })
                  : undefined
              }
              onOpen={recordPlaylistSelection}
            />
          </li>
        ))}
      </ul>
    </section>
  );

  const playlistsSource = () =>
    ownedPlaylists.isError ? (
      <div data-testid="search-playlists-error">
        <ErrorState message={ownedPlaylists.error.message} onRetry={() => void ownedPlaylists.refetch()} />
      </div>
    ) : ownedPlaylists.isPending ? (
      <section aria-label={t('search.matchingPlaylists')}>
        <SectionHeader title={t('search.playlists')} />
        <SkeletonRows count={3} />
      </section>
    ) : matches.length > 0 ? (
      renderPlaylistMatches()
    ) : (
      <EmptyState title={t('search.noMatches', { query })} hint={t('search.noMatchesHint')} />
    );

  const catalogSource = (kind: SearchTypeFilter) => {
    const tracks = results.data?.tracks ?? [];
    const albums = results.data?.albums ?? [];
    const artists = results.data?.artists ?? [];
    if (results.isPending) {
      return (
        <section aria-label={t(FILTER_MATCHING_KEYS[kind])}>
          <SectionHeader title={t(FILTER_LABEL_KEYS[kind])} />
          <SkeletonRows count={6} />
        </section>
      );
    }
    if (results.isError) {
      return (
        <div data-testid="search-catalog-error">
          <ErrorState message={results.error.message} onRetry={() => void results.refetch()} />
        </div>
      );
    }
    const items = kind === 'tracks' ? tracks : kind === 'albums' ? albums : artists;
    if (items.length === 0) {
      return <EmptyState title={t('search.noMatches', { query })} hint={t('search.noMatchesHint')} />;
    }
    if (kind === 'tracks') {
      return (
        <TrackList tracks={tracks} context={{ label: t('search.resultsFor', { query }) }} showAlbumColumn onRowOpen={recordTrackSelection} />
      );
    }
    if (kind === 'albums') {
      return (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {albums.map((album) => (
            <AlbumCard key={album.id} album={album} onOpen={recordAlbumSelection} />
          ))}
        </div>
      );
    }
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {artists.map((artist) => (
          <ArtistCard key={artist.id} artist={artist} onOpen={recordArtistSelection} />
        ))}
      </div>
    );
  };

  const tracks = results.data?.tracks ?? [];
  const albums = results.data?.albums ?? [];
  const artists = results.data?.artists ?? [];
  const catalogEmpty = tracks.length === 0 && albums.length === 0 && artists.length === 0;
  const everySourceEmpty =
    results.isSuccess && catalogEmpty && ownedPlaylists.isSuccess && matches.length === 0;

  return (
    <div className="space-y-5">
      <h1 className="display text-3xl text-paper sm:text-4xl">{t('search.title')}</h1>

      <div role="search" className="relative max-w-2xl">
        <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-paper-faint">
          <SearchIcon size={17} />
        </span>
        <input
          className="field-input catalog-search-input"
          data-testid="search-input"
          type="search"
          placeholder={t('search.placeholder')}
          aria-label={t('search.label')}
          value={text}
          onChange={(event) => {
            const next = event.target.value;
            if (next.trim().length === 0) typingCommit.current = null;
            setDraft({ baseQuery: initialQuery, text: next });
          }}
          onBlur={() => {
            typingCommit.current = null;
          }}
        />
      </div>

      {showStartPage ? (
        <div className="space-y-8" data-testid="search-start">
          {recents.length > 0 ? (
            <section aria-label={t('search.recentSearches')} data-testid="recent-searches" className="max-w-2xl">
              <SectionHeader
                title={t('search.recentSearches')}
                action={
                  <button
                    type="button"
                    className="btn btn-ghost px-3 py-1.5 text-sm"
                    data-testid="recent-searches-clear"
                    onClick={() => clearRecentSearches()}
                  >
                    {t('search.clearRecentSearches')}
                  </button>
                }
              />
              <ul className="space-y-1">
                {recents.map((recent) => (
                  <li key={recent} className="flex items-center gap-1">
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-paper-dim transition hover:bg-white/5 hover:text-paper"
                      data-testid="recent-search-entry"
                      onClick={() => runRecentSearch(recent)}
                    >
                      <HistoryIcon size={15} className="shrink-0 text-paper-faint" />
                      <span className="truncate">{recent}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn shrink-0"
                      aria-label={t('search.removeRecentSearch', { query: recent })}
                      data-testid="recent-search-remove"
                      onClick={() => {
                        if (accountId != null) removeRecentSearch(accountId, recent);
                      }}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {selections.length > 0 ? (
            <section aria-label={t('search.recentSelections')} data-testid="recent-selections" className="max-w-2xl">
              <SectionHeader
                title={t('search.recentSelections')}
                action={
                  <button
                    type="button"
                    className="btn btn-ghost px-3 py-1.5 text-sm"
                    data-testid="recent-selections-clear"
                    onClick={() => clearRecentSelections()}
                  >
                    {t('search.clearRecentSelections')}
                  </button>
                }
              />
              <ul className="space-y-1">
                {selections.map((selection) => (
                  <RecentSelectionRow
                    key={`${selection.kind}:${selection.id}`}
                    selection={selection}
                    removeLabel={t('search.removeRecentSelection', { name: selection.title })}
                    onRemove={() => {
                      if (accountId != null) removeRecentSelection(accountId, selection);
                    }}
                  />
                ))}
              </ul>
            </section>
          ) : null}

          {history.isPending || recentPlayed.isPending ? (
            <section aria-label={t('search.recentlyPlayed')}>
              <SectionHeader title={t('search.recentlyPlayed')} />
              <SkeletonRows count={3} />
            </section>
          ) : history.isError ? (
            <div data-testid="search-history-error" className="max-w-2xl">
              <ErrorState message={history.error.message} onRetry={() => void history.refetch()} />
            </div>
          ) : recentPlayed.tracks.length > 0 ? (
            <section aria-label={t('search.recentlyPlayed')} data-testid="search-recently-played">
              <SectionHeader title={t('search.recentlyPlayed')} />
              <TrackList
                tracks={recentPlayed.tracks}
                context={{ label: t('search.recentlyPlayed') }}
                showAlbumColumn
                showIndex={false}
              />
            </section>
          ) : null}

          {liked.isPending ? (
            <section aria-label={t('liked.title')}>
              <SectionHeader title={t('liked.title')} />
              <SkeletonRows count={3} />
            </section>
          ) : liked.isError ? (
            <div data-testid="search-liked-error" className="max-w-2xl">
              <ErrorState message={liked.error.message} onRetry={() => void liked.refetch()} />
            </div>
          ) : likedSlice.length > 0 ? (
            <section aria-label={t('liked.title')} data-testid="search-liked">
              <SectionHeader title={t('liked.title')} />
              <TrackList tracks={likedSlice} context={{ label: t('liked.title') }} showAlbumColumn showIndex={false} />
            </section>
          ) : null}

          {recents.length === 0
            && selections.length === 0
            && history.isSuccess
            && liked.isSuccess
            && !recentPlayed.isPending
            && recentPlayed.tracks.length === 0
            && likedSlice.length === 0 ? (
              <EmptyState title={t('search.startTitle')} hint={t('search.startHint')} />
            ) : null}
        </div>
      ) : null}

      {showStartPage || query.length === 0 ? null : (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t('search.filterLabel')} data-testid="search-filters">
            <button
              type="button"
              aria-pressed={activeFilter === 'all'}
              data-testid="search-filter-all"
              className={activeFilter === 'all' ? 'btn btn-brass px-4 py-1.5 text-sm' : 'btn btn-ghost px-4 py-1.5 text-sm'}
              onClick={() => setFilter(null)}
            >
              {t('search.filterAll')}
            </button>
            {SEARCH_TYPE_FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={activeFilter === value}
                data-testid={`search-filter-${value}`}
                className={activeFilter === value ? 'btn btn-brass px-4 py-1.5 text-sm' : 'btn btn-ghost px-4 py-1.5 text-sm'}
                onClick={() => setFilter(value)}
              >
                {t(FILTER_LABEL_KEYS[value])}
              </button>
            ))}
          </div>

          {activeFilter === 'all' ? (
            <div className="space-y-10">
              {results.isError ? (
                <div data-testid="search-catalog-error">
                  <ErrorState message={results.error.message} onRetry={() => void results.refetch()} />
                </div>
              ) : results.isPending ? (
                <div className="space-y-6">
                  <SectionHeader title={t('search.resultsFor', { query })} />
                  <SkeletonRows count={6} />
                </div>
              ) : catalogEmpty ? null : (
                <div className="space-y-10">
                  {tracks.length > 0 ? (
                    <section aria-label={t('search.matchingTracks')}>
                      <SectionHeader title={t('search.tracks')} />
                      <TrackList
                        tracks={tracks}
                        context={{ label: t('search.resultsFor', { query }) }}
                        showAlbumColumn
                        onRowOpen={recordTrackSelection}
                      />
                    </section>
                  ) : null}
                  {albums.length > 0 ? (
                    <section aria-label={t('search.matchingAlbums')}>
                      <SectionHeader title={t('search.albums')} />
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                        {albums.map((album) => (
                          <AlbumCard key={album.id} album={album} onOpen={recordAlbumSelection} />
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {artists.length > 0 ? (
                    <section aria-label={t('search.matchingArtists')}>
                      <SectionHeader title={t('search.artists')} />
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                        {artists.map((artist) => (
                          <ArtistCard key={artist.id} artist={artist} onOpen={recordArtistSelection} />
                        ))}
                      </div>
                    </section>
                  ) : null}
                </div>
              )}

              {ownedPlaylists.isError ? (
                <div data-testid="search-playlists-error">
                  <ErrorState message={ownedPlaylists.error.message} onRetry={() => void ownedPlaylists.refetch()} />
                </div>
              ) : ownedPlaylists.isPending ? (
                <section aria-label={t('search.matchingPlaylists')}>
                  <SectionHeader title={t('search.playlists')} />
                  <SkeletonRows count={3} />
                </section>
              ) : matches.length > 0 ? (
                renderPlaylistMatches()
              ) : null}

              {everySourceEmpty ? (
                <EmptyState title={t('search.noMatches', { query })} hint={t('search.noMatchesHint')} />
              ) : null}
            </div>
          ) : activeFilter === 'playlists' ? (
            playlistsSource()
          ) : (
            catalogSource(activeFilter)
          )}
        </>
      )}
    </div>
  );
}

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import {
  albumPagesQuery,
  artistPagesQuery,
  historyPagesQuery,
  likedTracksQuery,
  meQuery,
  playlistListQuery,
  playlistTagFilterQuery,
} from '../api/queries';
import { useCreatePlaylist } from '../library/playlists';
import { playSelectionInOrder, playSelectionShuffled } from '../library/playback';
import {
  buildPlaylistTree,
  collectTagChoices,
  foldTag,
  matchPlaylistsByName,
  type PlaylistBranch,
} from '../library/organization';
import { trackFromApi } from '../player/queue';
import { AlbumCard, ArtistCard, PlaylistCard, PlaylistSummaryRow } from '../components/cards';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid, SkeletonRows } from '../components/states';
import { CloseIcon, HistoryIcon, HeartIcon, PlayIcon, SearchIcon, ShieldIcon, ShuffleIcon, TagIcon } from '../components/icons';
import type { PlaylistSummary } from '../api/client/types.gen';

// The tag-filter request carries at most this many selected labels.
const maxSelectedTags = 16;

// Load more fetches the next bounded page in place; the button disappears
// once the catalog reports a short page.
function LoadMoreButton({
  testid,
  isPending,
  onClick,
}: {
  testid: string;
  isPending: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-4 flex justify-center">
      <button type="button" className="btn btn-ghost" data-testid={testid} disabled={isPending} onClick={onClick}>
        {isPending ? t('common.loading') : t('libraryPage.loadMore')}
      </button>
    </div>
  );
}

// Quick access tiles for the personal views that are not album grids.
function QuickAccessCards({ historyLabel, likedCount }: { historyLabel: string; likedCount: number | null }) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="library-quick-access">
      <Link
        to="/liked"
        className="panel flex items-center gap-4 px-4 py-4 transition hover:border-brass-300/40"
        data-testid="quick-liked"
      >
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-brass-400/15 text-brass-300">
          <HeartIcon size={18} />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-paper">{t('libraryPage.likedTracks')}</span>
          <span className="block text-xs text-paper-faint" data-testid="quick-liked-count">
            {likedCount == null ? t('libraryPage.personalFavorites') : t('libraryPage.tracks', { count: likedCount })}
          </span>
        </span>
      </Link>
      <Link
        to="/history"
        className="panel flex items-center gap-4 px-4 py-4 transition hover:border-brass-300/40"
        data-testid="quick-history"
      >
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-brass-400/15 text-brass-300">
          <HistoryIcon size={18} />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-paper">{t('libraryPage.listeningHistory')}</span>
          <span className="block text-xs text-paper-faint" data-testid="quick-history-count">
            {historyLabel}
          </span>
        </span>
      </Link>
    </div>
  );
}

function NewPlaylistControl() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const create = useCreatePlaylist();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const trimmed = name.trim();
    if (trimmed.length === 0 || create.isPending) return;
    setError(null);
    create.mutate(trimmed, {
      onSuccess: (outcome) => {
        if (outcome.ok) {
          setName('');
          void navigate({ to: '/playlists/$playlistId', params: { playlistId: outcome.detail.id } });
        } else {
          setError(outcome.message);
        }
      },
      onError: () => {
        setError(t('errors.playlistCreateFailed'));
      },
    });
  };

  return (
    <div className="mb-4">
      <div className="flex gap-2">
        <input
          className="field-input flex-1"
          data-testid="playlist-name-input"
          placeholder={t('libraryPage.newPlaylistName')}
          aria-label={t('libraryPage.newPlaylistName')}
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
          }}
        />
        <button
          type="button"
          className="btn btn-brass shrink-0"
          data-testid="playlist-create"
          disabled={name.trim().length === 0 || create.isPending}
          onClick={submit}
        >
          {create.isPending ? t('libraryPage.creating') : t('libraryPage.create')}
        </button>
      </div>
      {error != null ? (
        <p className="mt-2 text-xs text-clay-400" role="status" data-testid="playlist-create-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Nested sub-playlists under one root card: compact navigable rows, each
// able to carry its own nested group one level deeper.
function NestedPlaylistRows({ branches, depth }: { branches: PlaylistBranch[]; depth: number }) {
  return (
    <ul className="space-y-1" data-testid={depth === 0 ? 'playlist-children' : undefined}>
      {branches.map((branch) => (
        <li key={branch.playlist.id}>
          <PlaylistSummaryRow playlist={branch.playlist} />
          {branch.children.length > 0 ? (
            <div className="ml-4 border-l border-white/10 pl-2">
              <NestedPlaylistRows branches={branch.children} depth={depth + 1} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

// The playlist grid renders one cell per root playlist, with that group's
// nested playlists listed under the card.
function PlaylistHierarchy({ playlists }: { playlists: PlaylistSummary[] }) {
  const tree = useMemo(() => buildPlaylistTree(playlists), [playlists]);
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
      {tree.roots.map((branch) => (
        <div key={branch.playlist.id} className="flex flex-col gap-3">
          <PlaylistCard playlist={branch.playlist} />
          {branch.children.length > 0 ? <NestedPlaylistRows branches={branch.children} depth={0} /> : null}
        </div>
      ))}
    </div>
  );
}

// Name search over the listener's playlists, matched locally against the
// account-scoped list. The plain hierarchy stays in place until the query
// carries text, so a blank or whitespace-only field never rewrites the
// Library view. Enter opens the first match, Escape and the clear button
// empty the field again, and each compact row names its parent chain so
// similarly named lists navigate unambiguously to their own playlist.
function PlaylistFinder({ playlists, children }: { playlists: PlaylistSummary[]; children: ReactNode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const matches = useMemo(() => matchPlaylistsByName(playlists, query), [playlists, query]);
  const searching = matches != null;

  const clear = () => {
    setQuery('');
    inputRef.current?.focus();
  };

  const openFirstMatch = () => {
    const first = matches?.[0];
    if (first != null) {
      void navigate({ to: '/playlists/$playlistId', params: { playlistId: first.playlist.id } });
    }
  };

  return (
    <>
      <section className="panel p-4" aria-labelledby="playlist-finder-heading" data-testid="playlist-finder">
        <label
          id="playlist-finder-heading"
          htmlFor="playlist-finder-input"
          className="flex items-center gap-2 text-sm font-semibold text-paper"
        >
          <SearchIcon size={15} className="text-brass-300" />
          {t('libraryPage.playlistFinder')}
        </label>
        <div className="mt-3 flex gap-2">
          <input
            ref={inputRef}
            id="playlist-finder-input"
            className="field-input min-w-0 flex-1"
            type="text"
            autoComplete="off"
            data-testid="playlist-finder-input"
            placeholder={t('libraryPage.playlistFinderPlaceholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') clear();
              if (event.key === 'Enter') openFirstMatch();
            }}
          />
          <button
            type="button"
            className="btn btn-ghost shrink-0 px-3 py-1.5"
            aria-label={t('libraryPage.playlistFinderClear')}
            data-testid="playlist-finder-clear"
            disabled={query.length === 0}
            onClick={clear}
          >
            <CloseIcon size={14} />
          </button>
        </div>
        {searching ? (
          matches.length === 0 ? (
            <div className="mt-3 space-y-1" data-testid="playlist-finder-empty">
              <p className="text-sm text-paper-dim [overflow-wrap:anywhere]" role="status">
                {t('libraryPage.playlistFinderNoMatches', { query: query.trim() })}
              </p>
              <p className="text-xs text-paper-faint">{t('libraryPage.playlistFinderNoMatchesHint')}</p>
            </div>
          ) : (
            <div className="mt-3" data-testid="playlist-finder-results">
              <p className="text-xs text-paper-dim" role="status">{t('libraryPage.matchedPlaylists', { count: matches.length })}</p>
              <ul className="mt-1 space-y-1">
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
                    />
                  </li>
                ))}
              </ul>
            </div>
          )
        ) : null}
      </section>
      {searching ? null : children}
    </>
  );
}

// Tag selection over the listener's actual library with explicit combined
// playback. The server resolves the selection, so Play and Shuffle use the
// same walk order, deduplication and reported bound as the contract. Play
// starts the resolved order deterministically and Shuffle picks a random
// start with shuffle on, regardless of the shuffle state a previous queue
// left behind.
function PlaylistTagFilter({ playlists }: { playlists: PlaylistSummary[] }) {
  const { t } = useTranslation();
  const choices = useMemo(() => collectTagChoices(playlists), [playlists]);
  const [selected, setSelected] = useState<string[]>([]);
  const [matchMode, setMatchMode] = useState<'any' | 'all'>('any');
  const selection = useQuery({ ...playlistTagFilterQuery(selected, matchMode), enabled: selected.length > 0 });

  if (choices.length === 0) return null;

  const toggleTag = (label: string) => {
    const folded = foldTag(label);
    setSelected((current) =>
      current.some((chosen) => foldTag(chosen) === folded)
        ? current.filter((chosen) => foldTag(chosen) !== folded)
        : [...current, label],
    );
  };

  const selectionActive = selected.length > 0;
  const combined = selection.data?.tracks ?? [];
  const playCombined = () => {
    if (combined.length === 0 || selection.isFetching) return;
    playSelectionInOrder(combined.map(trackFromApi));
  };
  const shuffleCombined = () => {
    if (combined.length === 0 || selection.isFetching) return;
    playSelectionShuffled(combined.map(trackFromApi));
  };

  return (
    <section className="panel p-4" aria-labelledby="tag-filter-heading" data-testid="playlist-tag-filter">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="tag-filter-heading" className="flex items-center gap-2 text-sm font-semibold text-paper">
          <TagIcon size={15} className="text-brass-300" />
          {t('libraryPage.tagFilter')}
        </h3>
        <fieldset className="flex items-center gap-3 text-xs text-paper-dim">
          <legend className="sr-only">{t('libraryPage.tagFilterMatch')}</legend>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              name="tag-match"
              value="any"
              checked={matchMode === 'any'}
              onChange={() => setMatchMode('any')}
            />
            {t('libraryPage.matchAny')}
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              name="tag-match"
              value="all"
              checked={matchMode === 'all'}
              onChange={() => setMatchMode('all')}
            />
            {t('libraryPage.matchAll')}
          </label>
        </fieldset>
      </div>

      <div className="mt-3 flex flex-wrap gap-2" data-testid="tag-filter-choices">
        {choices.map((label) => {
          const pressed = selected.some((chosen) => foldTag(chosen) === foldTag(label));
          // The selection bound matches the request contract so the server
          // never has to reject a client-composed selection.
          const atLimit = !pressed && selected.length >= maxSelectedTags;
          return (
            <button
              key={label}
              type="button"
              className={pressed ? 'btn btn-brass px-3 py-1 text-xs' : 'btn btn-ghost px-3 py-1 text-xs'}
              aria-pressed={pressed}
              disabled={atLimit}
              data-testid={`tag-filter-choice-${label}`}
              onClick={() => toggleTag(label)}
            >
              {label}
            </button>
          );
        })}
      </div>

      {selectionActive ? (
        selection.isPending ? (
          <div className="mt-4">
            <SkeletonRows count={2} />
          </div>
        ) : selection.isError ? (
          <div className="mt-4">
            <ErrorState message={selection.error.message} onRetry={() => void selection.refetch()} />
          </div>
        ) : selection.data == null || selection.data.playlists.length === 0 ? (
          <p className="mt-4 text-xs text-paper-faint" data-testid="tag-filter-empty">
            {t('libraryPage.tagFilterNoMatches')}
          </p>
        ) : (
          <div className="mt-4 space-y-3" data-testid="tag-filter-result">
            <p className="text-xs text-paper-dim">
              {t('libraryPage.matchedPlaylists', { count: selection.data.playlists.length })}
              <span className="ml-2 text-paper-faint">
                {t('libraryPage.combinedTracks', { count: selection.data.trackCount })}
              </span>
            </p>
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-paper-faint">
              {selection.data.playlists.map((playlist) => (
                <Link
                  key={playlist.id}
                  to="/playlists/$playlistId"
                  params={{ playlistId: playlist.id }}
                  className="hover:text-brass-300 hover:underline"
                >
                  {playlist.name}
                </Link>
              ))}
            </p>
            {selection.data.truncated ? (
              <p className="text-xs text-clay-400" role="status" data-testid="tag-filter-truncated">
                {t('libraryPage.tagFilterTruncated', { limit: selection.data.limit })}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                className="btn btn-brass"
                data-testid="tag-filter-play"
                disabled={combined.length === 0 || selection.isFetching}
                onClick={playCombined}
              >
                <PlayIcon size={16} />
                {t('common.play')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="tag-filter-shuffle"
                disabled={combined.length === 0 || selection.isFetching}
                onClick={shuffleCombined}
              >
                <ShuffleIcon size={16} />
                {t('common.shuffle')}
              </button>
            </div>
          </div>
        )
      ) : (
        <p className="mt-4 text-xs text-paper-faint">{t('libraryPage.tagFilterHint')}</p>
      )}
    </section>
  );
}

export function LibraryPage() {
  const { t } = useTranslation();
  const albumPages = useInfiniteQuery(albumPagesQuery('alphabetical'));
  const artistPages = useInfiniteQuery(artistPagesQuery());
  const playlists = useQuery(playlistListQuery());
  const liked = useQuery({ ...likedTracksQuery(), select: (tracks) => tracks.length });
  const history = useInfiniteQuery(historyPagesQuery());
  const identity = useQuery(meQuery());

  const albums = albumPages.data?.pages.flat() ?? [];
  const artists = artistPages.data?.pages.flat() ?? [];
  const playlistRows = playlists.data ?? [];
  const artistArtworkByAlbum = new Map(albums.map((album) => [album.artistId ?? album.id, album.id]));
  const historyCount = history.data?.pages.reduce((sum, page) => sum + page.length, 0);
  const historyLabel = historyCount == null
    ? t('libraryPage.qualifyingListens')
    : t(history.hasNextPage ? 'libraryPage.playsWithMore' : 'libraryPage.plays', { count: historyCount });

  return (
    <div className="space-y-10">
      <header>
        <div className="flex items-start justify-between gap-4">
          <h1 className="display text-3xl text-paper sm:text-4xl">{t('libraryPage.title')}</h1>
          {identity.data?.role === 'admin' ? (
            <Link to="/admin" className="btn btn-ghost shrink-0 gap-2 px-3 py-1.5 text-xs" data-testid="admin-console-link">
              <ShieldIcon size={14} />
              {t('libraryPage.adminConsole')}
            </Link>
          ) : null}
        </div>
      </header>

      <QuickAccessCards historyLabel={historyLabel} likedCount={liked.data ?? null} />

      <PlaylistTagFilter playlists={playlistRows} />

      <section aria-labelledby="playlists-heading">
        <SectionHeader title={t('libraryPage.playlists')} id="playlists-heading" />
        <NewPlaylistControl />
        {playlists.isPending ? (
          <SkeletonGrid count={3} />
        ) : playlists.isError ? (
          <ErrorState message={playlists.error.message} onRetry={() => void playlists.refetch()} />
        ) : playlistRows.length === 0 ? (
          <EmptyState
            title={t('libraryPage.noPlaylists')}
            hint={t('libraryPage.noPlaylistsHint')}
          />
        ) : (
          <div className="space-y-4">
            <PlaylistFinder playlists={playlistRows}>
              <PlaylistHierarchy playlists={playlistRows} />
            </PlaylistFinder>
          </div>
        )}
      </section>

      <section aria-labelledby="albums-heading">
        <SectionHeader title={t('libraryPage.albums')} id="albums-heading" />
        {albumPages.isPending ? (
          <SkeletonGrid count={5} />
        ) : albumPages.isError ? (
          <ErrorState message={albumPages.error.message} onRetry={() => void albumPages.refetch()} />
        ) : albums.length === 0 ? (
          <EmptyState title={t('libraryPage.noAlbums')} hint={t('libraryPage.noAlbumsHint')} />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {albums.map((album) => (
                <AlbumCard key={album.id} album={album} />
              ))}
            </div>
            {albumPages.hasNextPage ? (
              <LoadMoreButton
                testid="load-more-albums"
                isPending={albumPages.isFetchingNextPage}
                onClick={() => void albumPages.fetchNextPage()}
              />
            ) : null}
          </>
        )}
      </section>

      <section aria-labelledby="artists-heading">
        <SectionHeader title={t('libraryPage.artists')} id="artists-heading" />
        {artistPages.isPending ? (
          <SkeletonGrid count={5} />
        ) : artistPages.isError ? (
          <ErrorState message={artistPages.error.message} onRetry={() => void artistPages.refetch()} />
        ) : artists.length === 0 ? (
          <EmptyState title={t('libraryPage.noArtists')} hint={t('libraryPage.noArtistsHint')} />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {artists.map((artist) => (
                <ArtistCard
                  key={artist.id}
                  artist={artist}
                  albumArtworkId={artistArtworkByAlbum.get(artist.id) ?? artist.id}
                />
              ))}
            </div>
            {artistPages.hasNextPage ? (
              <LoadMoreButton
                testid="load-more-artists"
                isPending={artistPages.isFetchingNextPage}
                onClick={() => void artistPages.fetchNextPage()}
              />
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

import { useState } from 'react';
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
} from '../api/queries';
import { useCreatePlaylist } from '../library/playlists';
import { AlbumCard, ArtistCard, PlaylistCard } from '../components/cards';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid } from '../components/states';
import { HistoryIcon, HeartIcon, ShieldIcon } from '../components/icons';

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
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {playlistRows.map((playlist) => (
              <PlaylistCard key={playlist.id} playlist={playlist} />
            ))}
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

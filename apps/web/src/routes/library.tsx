import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  albumListQuery,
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
  return (
    <div className="mt-4 flex justify-center">
      <button type="button" className="btn btn-ghost" data-testid={testid} disabled={isPending} onClick={onClick}>
        {isPending ? 'Loading' : 'Load more'}
      </button>
    </div>
  );
}

// Quick access tiles for the personal views that are not album grids.
function QuickAccessCards({ historyCount, likedCount }: { historyCount: number | null; likedCount: number | null }) {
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
          <span className="block truncate text-sm font-semibold text-paper">Liked tracks</span>
          <span className="block text-xs text-paper-faint" data-testid="quick-liked-count">
            {likedCount == null ? 'Personal favorites' : `${likedCount} ${likedCount === 1 ? 'track' : 'tracks'}`}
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
          <span className="block truncate text-sm font-semibold text-paper">Listening history</span>
          <span className="block text-xs text-paper-faint" data-testid="quick-history-count">
            {historyCount == null ? 'Qualifying listens' : `${historyCount} ${historyCount === 1 ? 'play' : 'plays'}`}
          </span>
        </span>
      </Link>
    </div>
  );
}

function NewPlaylistControl() {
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
        setError('The playlist could not be created. Check the connection and try again.');
      },
    });
  };

  return (
    <div className="mb-4">
      <div className="flex gap-2">
        <input
          className="field-input flex-1"
          data-testid="playlist-name-input"
          placeholder="New playlist name"
          aria-label="New playlist name"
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
          {create.isPending ? 'Creating' : 'Create'}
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
  const albumsRecent = useQuery({ ...albumListQuery('newest'), select: (albums) => albums.slice(0, 6) });
  const albumPages = useInfiniteQuery(albumPagesQuery('alphabetical'));
  const artistPages = useInfiniteQuery(artistPagesQuery());
  const playlists = useQuery(playlistListQuery());
  const liked = useQuery({ ...likedTracksQuery(), select: (tracks) => tracks.length });
  const history = useInfiniteQuery(historyPagesQuery());
  const identity = useQuery(meQuery());

  const recent = albumsRecent.data ?? [];
  const albums = albumPages.data?.pages.flat() ?? [];
  const artists = artistPages.data?.pages.flat() ?? [];
  const playlistRows = playlists.data ?? [];
  const artistArtworkByAlbum = new Map(albums.map((album) => [album.artistId ?? album.id, album.id]));
  const historyCount = history.data?.pages.reduce((sum, page) => sum + page.length, 0) ?? null;

  return (
    <div className="space-y-10">
      <header>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="overline">Shared catalog and private library</p>
            <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Library</h1>
            <p className="mt-2 max-w-xl text-sm text-paper-dim">
              Personal playlists and liked tracks alongside the collection shared by every listener.
            </p>
          </div>
          {identity.data?.role === 'admin' ? (
            <Link to="/admin" className="btn btn-ghost shrink-0 gap-2 px-3 py-1.5 text-xs" data-testid="admin-console-link">
              <ShieldIcon size={14} />
              Admin console
            </Link>
          ) : null}
        </div>
      </header>

      <QuickAccessCards historyCount={historyCount} likedCount={liked.data ?? null} />

      <section aria-labelledby="playlists-heading">
        <SectionHeader title="Playlists" id="playlists-heading" />
        <NewPlaylistControl />
        {playlists.isPending ? (
          <SkeletonGrid count={3} />
        ) : playlists.isError ? (
          <ErrorState message={playlists.error.message} onRetry={() => void playlists.refetch()} />
        ) : playlistRows.length === 0 ? (
          <EmptyState
            title="No playlists yet"
            hint="Create a playlist above and add tracks from any album or search result."
          />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {playlistRows.map((playlist) => (
              <PlaylistCard key={playlist.id} playlist={playlist} />
            ))}
          </div>
        )}
      </section>

      {recent.length > 0 ? (
        <section aria-labelledby="recent-heading">
          <SectionHeader title="Recently added" id="recent-heading" />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
            {recent.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        </section>
      ) : null}

      <section aria-labelledby="albums-heading">
        <SectionHeader title="Albums" id="albums-heading" />
        {albumPages.isPending ? (
          <SkeletonGrid count={5} />
        ) : albumPages.isError ? (
          <ErrorState message={albumPages.error.message} onRetry={() => void albumPages.refetch()} />
        ) : albums.length === 0 ? (
          <EmptyState title="No albums yet" hint="The catalog fills in once the music library is scanned." />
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
        <SectionHeader title="Artists" id="artists-heading" />
        {artistPages.isPending ? (
          <SkeletonGrid count={5} />
        ) : artistPages.isError ? (
          <ErrorState message={artistPages.error.message} onRetry={() => void artistPages.refetch()} />
        ) : artists.length === 0 ? (
          <EmptyState title="No artists yet" hint="Artists appear after the first library scan." />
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

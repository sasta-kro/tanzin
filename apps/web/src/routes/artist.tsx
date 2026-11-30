import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { artistDetailQuery, albumListQuery } from '../api/queries';
import { AlbumCard } from '../components/cards';
import { Artwork } from '../components/Artwork';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid } from '../components/states';

export function ArtistPage({ artistId }: { artistId: string }) {
  const detail = useQuery(artistDetailQuery(artistId));
  const albums = useQuery(albumListQuery('alphabetical'));

  if (detail.isPending) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-end">
          <div className="skeleton h-40 w-40 rounded-full" />
          <div className="space-y-3">
            <div className="skeleton h-4 w-20" />
            <div className="skeleton h-10 w-56" />
          </div>
        </div>
        <SkeletonGrid count={4} />
      </div>
    );
  }
  if (detail.isError || detail.data == null) {
    return (
      <ErrorState
        message={detail.error?.message ?? 'This artist is unavailable.'}
        onRetry={() => void detail.refetch()}
      />
    );
  }

  const artist = detail.data;
  const ownAlbums = artist.albums.length > 0
    ? artist.albums
    : (albums.data ?? []).filter((album) => album.artistId === artist.id);

  return (
    <div className="space-y-10">
      <header className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
        <div className="cover h-40 w-40 shrink-0 overflow-hidden rounded-full sm:h-44 sm:w-44" data-testid="artist-hero-artwork">
          <Artwork opaqueId={ownAlbums[0]?.id ?? artist.id} alt={`Portrait of ${artist.name}`} size={300} className="h-full w-full" />
        </div>
        <div className="text-center sm:text-left">
          <p className="overline">Artist</p>
          <h1 className="display mt-1 text-4xl text-paper sm:text-5xl">{artist.name}</h1>
          <p className="mt-2 text-sm text-paper-dim">
            {ownAlbums.length > 0
              ? `${ownAlbums.length} ${ownAlbums.length === 1 ? 'album' : 'albums'} in the shared catalog`
              : 'No albums in the shared catalog yet'}
          </p>
        </div>
      </header>

      <section aria-label="Albums by this artist">
        <SectionHeader title="Albums" />
        {ownAlbums.length === 0 ? (
          <EmptyState title="No albums yet" hint="Albums appear here once the library scan indexes them." />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {ownAlbums.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        )}
      </section>

      <p className="text-sm text-paper-faint">
        Looking for the source tracks?{' '}
        <Link to="/search" className="text-brass-300 hover:underline">
          Search the catalog
        </Link>
      </p>
    </div>
  );
}

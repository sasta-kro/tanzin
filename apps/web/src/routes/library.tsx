import { useQuery } from '@tanstack/react-query';
import { albumListQuery, artistListQuery } from '../api/queries';
import { AlbumCard, ArtistCard } from '../components/cards';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid } from '../components/states';

export function LibraryPage() {
  const albumsAlphabetical = useQuery(albumListQuery('alphabetical'));
  const albumsRecent = useQuery(albumListQuery('newest'));
  const artists = useQuery(artistListQuery());

  const recent = (albumsRecent.data ?? []).slice(0, 6);
  const all = albumsAlphabetical.data ?? [];
  const artistList = artists.data ?? [];
  const artistArtworkByAlbum = new Map(all.map((album) => [album.artistId ?? album.id, album.id]));

  return (
    <div className="space-y-10">
      <header>
        <p className="overline">Shared catalog</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Library</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          The full collection shared by every listener. Start an album, queue single tracks and keep browsing while
          playback continues.
        </p>
      </header>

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
        {albumsAlphabetical.isPending ? (
          <SkeletonGrid count={5} />
        ) : albumsAlphabetical.isError ? (
          <ErrorState message={albumsAlphabetical.error.message} onRetry={() => void albumsAlphabetical.refetch()} />
        ) : all.length === 0 ? (
          <EmptyState title="No albums yet" hint="The catalog fills in once the music library is scanned." />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {all.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="artists-heading">
        <SectionHeader title="Artists" id="artists-heading" />
        {artists.isPending ? (
          <SkeletonGrid count={5} />
        ) : artists.isError ? (
          <ErrorState message={artists.error.message} onRetry={() => void artists.refetch()} />
        ) : artistList.length === 0 ? (
          <EmptyState title="No artists yet" hint="Artists appear after the first library scan." />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {artistList.map((artist) => (
              <ArtistCard
                key={artist.id}
                artist={artist}
                albumArtworkId={artistArtworkByAlbum.get(artist.id) ?? artist.id}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

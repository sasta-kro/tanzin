import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { albumPagesQuery, albumListQuery, artistPagesQuery } from '../api/queries';
import { AlbumCard, ArtistCard } from '../components/cards';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid } from '../components/states';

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

export function LibraryPage() {
  const albumsRecent = useQuery({ ...albumListQuery('newest'), select: (albums) => albums.slice(0, 6) });
  const albumPages = useInfiniteQuery(albumPagesQuery('alphabetical'));
  const artistPages = useInfiniteQuery(artistPagesQuery());

  const recent = albumsRecent.data ?? [];
  const albums = albumPages.data?.pages.flat() ?? [];
  const artists = artistPages.data?.pages.flat() ?? [];
  const artistArtworkByAlbum = new Map(albums.map((album) => [album.artistId ?? album.id, album.id]));

  return (
    <div className="space-y-10">
      <header>
        <p className="overline">Shared catalog</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Library</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          The collection shared by every listener, page by page. Start an album, queue single tracks and keep browsing
          while playback continues.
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

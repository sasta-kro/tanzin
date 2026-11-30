import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { albumListQuery, historyPagesQuery } from '../api/queries';
import { AlbumCard } from '../components/cards';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid, SkeletonRows } from '../components/states';

// Home combines shared catalog selections with this account's listening
// record. Catalog reads reuse the library queries; the listening record is
// scoped server-side to the signed-in account.

function JumpBackIn() {
  const history = useInfiniteQuery(historyPagesQuery());
  if (history.isPending) {
    return <SkeletonRows count={4} />;
  }
  if (history.isError) {
    return <ErrorState message={history.error.message} onRetry={() => void history.refetch()} />;
  }
  const events = history.data?.pages[0] ?? [];
  if (events.length === 0) {
    return (
      <EmptyState
        title="Nothing played yet"
        hint="Qualifying listens appear here so the next visit can pick up where the last one ended."
      />
    );
  }
  // One row per track: the most recent occurrence of each track.
  const seen = new Set<string>();
  const rows = [];
  for (const event of events) {
    if (seen.has(event.track.id)) continue;
    seen.add(event.track.id);
    rows.push(event.track);
    if (rows.length >= 6) break;
  }
  return <TrackList tracks={rows} context={{ label: 'Recently played' }} showAlbumColumn showIndex={false} />;
}

export function HomePage() {
  const albumsRecent = useQuery({ ...albumListQuery('newest'), select: (albums) => albums.slice(0, 6) });
  const albumsCatalog = useQuery({
    ...albumListQuery('alphabetical'),
    select: (albums) => albums.slice(0, 6),
  });

  const recent = albumsRecent.data ?? [];
  const catalog = albumsCatalog.data ?? [];

  return (
    <div className="space-y-10">
      <header>
        <p className="overline">Home</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Good listening</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          The shared catalog alongside personal listening. Playback continues across every view.
        </p>
      </header>

      <section aria-labelledby="jump-heading">
        <SectionHeader
          title="Jump back in"
          id="jump-heading"
          action={
            <Link to="/history" className="text-xs font-semibold text-brass-300 hover:underline">
              Full history
            </Link>
          }
        />
        <JumpBackIn />
      </section>

      <section aria-labelledby="home-recent-heading">
        <SectionHeader
          title="Recently added"
          id="home-recent-heading"
          action={
            <Link to="/library" className="text-xs font-semibold text-brass-300 hover:underline">
              Browse library
            </Link>
          }
        />
        {albumsRecent.isPending ? (
          <SkeletonGrid count={4} />
        ) : albumsRecent.isError ? (
          <ErrorState message={albumsRecent.error.message} onRetry={() => void albumsRecent.refetch()} />
        ) : recent.length === 0 ? (
          <EmptyState title="No albums yet" hint="The catalog fills in once the music library is scanned." />
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
            {recent.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        )}
      </section>

      {catalog.length > 0 ? (
        <section aria-labelledby="home-catalog-heading">
          <SectionHeader title="From the catalog" id="home-catalog-heading" />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
            {catalog.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

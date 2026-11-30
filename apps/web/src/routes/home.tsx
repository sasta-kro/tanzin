import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { albumListQuery } from '../api/queries';
import { AlbumCard } from '../components/cards';
import { FeaturedAlbum } from '../components/FeaturedAlbum';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid } from '../components/states';

export function HomePage() {
  const albums = useQuery(albumListQuery('newest'));
  const recent = albums.data?.slice(0, 12) ?? [];
  const featured = recent[0];

  return (
    <div className="home-content">
      {featured != null ? <FeaturedAlbum key={featured.id} album={featured} /> : (
        <div className="featured-album">
          <div className="featured-album-copy">
            <h1 className="display featured-title">Home</h1>
          </div>
        </div>
      )}
      <section aria-labelledby="home-recent-heading">
        <SectionHeader title="Recently added" id="home-recent-heading" action={
          <Link to="/library" className="section-link">Browse library <span aria-hidden="true">›</span></Link>
        } />
        {albums.isPending ? <SkeletonGrid count={5} /> : albums.isError ? (
          <ErrorState message={albums.error.message} onRetry={() => void albums.refetch()} />
        ) : recent.length === 0 ? (
          <EmptyState title="No albums yet" hint="Albums appear after the library scan." />
        ) : (
          <div className="album-shelf">
            {recent.map((album) => <AlbumCard key={album.id} album={album} />)}
          </div>
        )}
      </section>
    </div>
  );
}

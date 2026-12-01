import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { albumListQuery, historyPagesQuery } from '../api/queries';
import { AlbumCard } from '../components/cards';
import { FeaturedAlbum } from '../components/FeaturedAlbum';
import { EmptyState, ErrorState, SectionHeader, SkeletonGrid, SkeletonRows } from '../components/states';

import { TrackList } from '../components/TrackList';

function JumpBackIn() {
  const { t } = useTranslation();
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
        title={t('home.nothingPlayed')}
        hint={t('home.nothingPlayedHint')}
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
  return <TrackList tracks={rows} context={{ label: t('home.recentlyPlayed') }} showAlbumColumn showIndex={false} />;
}

export function HomePage() {
  const { t } = useTranslation();
  const albums = useQuery(albumListQuery('newest'));
  const recent = albums.data?.slice(0, 12) ?? [];
  const featured = recent[0];
  const catalog = useQuery(albumListQuery('alphabetical'));
  const recentIds = new Set(recent.map((album) => album.id));
  const picks = catalog.data?.filter((album) => !recentIds.has(album.id)).slice(0, 6) ?? [];

  return (
    <div className="home-content">
      {featured != null ? <FeaturedAlbum key={featured.id} album={featured} /> : (
        <div className="featured-album">
          <div className="featured-album-copy">
            <h1 className="display featured-title">{t('home.title')}</h1>
          </div>
        </div>
      )}
      <section aria-labelledby="home-recent-heading">
        <SectionHeader title={t('home.recentlyAdded')} id="home-recent-heading" action={
          <Link to="/library" className="section-link">{t('home.browseLibrary')} <span aria-hidden="true">›</span></Link>
        } />
        {albums.isPending ? <SkeletonGrid count={5} /> : albums.isError ? (
          <ErrorState message={albums.error.message} onRetry={() => void albums.refetch()} />
        ) : recent.length === 0 ? (
          <EmptyState title={t('home.noAlbums')} hint={t('home.noAlbumsHint')} />
        ) : (
          <div className="album-shelf">
            {recent.map((album) => <AlbumCard key={album.id} album={album} />)}
          </div>
        )}
      </section>
      <section aria-labelledby="jump-heading">
        <SectionHeader title={t('home.recentlyPlayed')} id="jump-heading" action={
          <Link to="/history" className="section-link">{t('home.fullHistory')}</Link>
        } />
        <JumpBackIn />
      </section>
      {picks.length > 0 ? (
        <section aria-labelledby="home-catalog-heading">
          <SectionHeader title={t('home.fromTheCatalog')} id="home-catalog-heading" />
          <div className="album-shelf">{picks.map((album) => <AlbumCard key={album.id} album={album} />)}</div>
        </section>
      ) : null}
    </div>
  );
}

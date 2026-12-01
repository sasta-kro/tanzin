import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { Album } from '../api/client/types.gen';
import { useAlbumPlayback } from '../player/useAlbumPlayback';
import { Artwork } from './Artwork';
import { PlayIcon } from './icons';

export function FeaturedAlbum({ album }: { album: Album }) {
  const { t } = useTranslation();
  const { status, play } = useAlbumPlayback(album.id);

  return (
    <section className="featured-album" aria-labelledby="featured-title" data-testid="featured-album">
      <div className="featured-album-copy">
        <p className="featured-kicker">{t('featured.kicker')}</p>
        <h1 id="featured-title" className="display featured-title">
          <Link to="/albums/$albumId" params={{ albumId: album.id }}>{album.name}</Link>
        </h1>
        <p className="featured-artist">{album.artist}</p>
        <button
          type="button"
          className="btn btn-brass featured-play"
          data-testid="featured-play"
          disabled={status === 'loading'}
          onClick={() => void play()}
        >
          <PlayIcon size={18} />
          {status === 'loading' ? t('common.loading') : status === 'error' ? t('featured.retry') : t('featured.playAlbum')}
        </button>
        {status === 'error' ? <p className="mt-2 text-sm" role="status">{t('featured.loadError')}</p> : null}
      </div>
      <Link
        to="/albums/$albumId"
        params={{ albumId: album.id }}
        className="cover featured-cover"
        aria-label={t('featured.openAlbum', { name: album.name })}
      >
        <Artwork opaqueId={album.id} alt="" size={500} className="h-full w-full" />
      </Link>
    </section>
  );
}

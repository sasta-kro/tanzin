import { Link } from '@tanstack/react-router';
import type { Album } from '../api/client/types.gen';
import { useAlbumPlayback } from '../player/useAlbumPlayback';
import { Artwork } from './Artwork';
import { PlayIcon } from './icons';

export function FeaturedAlbum({ album }: { album: Album }) {
  const { status, play } = useAlbumPlayback(album.id);

  return (
    <section className="featured-album" aria-labelledby="featured-title" data-testid="featured-album">
      <div className="featured-album-copy">
        <p className="featured-kicker">Featured album</p>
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
          {status === 'loading' ? 'Loading' : status === 'error' ? 'Retry playback' : 'Play album'}
        </button>
        {status === 'error' ? <p className="mt-2 text-sm" role="status">The album could not be loaded.</p> : null}
      </div>
      <Link
        to="/albums/$albumId"
        params={{ albumId: album.id }}
        className="cover featured-cover"
        aria-label={`Open the album ${album.name}`}
      >
        <Artwork opaqueId={album.id} alt="" size={500} className="h-full w-full" />
      </Link>
    </section>
  );
}

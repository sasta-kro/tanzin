import { Link } from '@tanstack/react-router';
import { player } from '../player/controller';
import { trackFromApi, type TrackMeta } from '../player/queue';
import type { Album, Artist, Track } from '../api/client/types.gen';
import { Artwork } from './Artwork';
import { PlayIcon } from './icons';

export function AlbumCard({ album, tracks }: { album: Album; tracks?: Track[] }) {
  const fallback: TrackMeta[] = tracks?.map(trackFromApi) ?? [];
  return (
    <div className="cover-card relative" data-testid="album-card" data-album-id={album.id}>
      <Link to="/albums/$albumId" params={{ albumId: album.id }} className="block focus-visible:outline-none">
        <div className="cover aspect-square">
          <Artwork opaqueId={album.id} alt={`Cover of ${album.name}`} size={300} className="h-full w-full" />
        </div>
        <p className="mt-3 truncate text-sm font-semibold text-paper">{album.name}</p>
        <p className="truncate text-xs text-paper-dim">
          {album.artistId != null ? (
            <Link to="/artists/$artistId" params={{ artistId: album.artistId }} className="hover:text-brass-300">
              {album.artist}
            </Link>
          ) : (
            album.artist
          )}
          {album.year != null ? <span className="text-paper-faint"> {album.year}</span> : null}
        </p>
      </Link>
      <button
        type="button"
        className="play-fab"
        aria-label={`Play ${album.name}`}
        onClick={() => {
          if (fallback.length > 0) {
            player.playTrackList(fallback, 0);
          }
        }}
        title={fallback.length > 0 ? 'Play album' : 'Open the album to play'}
      >
        <PlayIcon size={20} />
      </button>
    </div>
  );
}

export function ArtistCard({ artist, albumArtworkId }: { artist: Artist; albumArtworkId?: string }) {
  return (
    <Link
      to="/artists/$artistId"
      params={{ artistId: artist.id }}
      className="cover-card block text-center"
      data-testid="artist-card"
      data-artist-id={artist.id}
    >
      <div className="cover mx-auto aspect-square w-full overflow-hidden rounded-full">
        <Artwork opaqueId={albumArtworkId ?? artist.id} alt={`Portrait of ${artist.name}`} size={300} className="h-full w-full" />
      </div>
      <p className="mt-3 truncate text-sm font-semibold text-paper">{artist.name}</p>
      <p className="text-xs text-paper-faint">Artist</p>
    </Link>
  );
}

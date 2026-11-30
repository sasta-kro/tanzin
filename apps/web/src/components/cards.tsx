import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { player } from '../player/controller';
import { trackFromApi } from '../player/queue';
import { albumDetailQuery } from '../api/queries';
import type { Album, Artist, PlaylistSummary } from '../api/client/types.gen';
import { Artwork } from './Artwork';
import { PlayIcon } from './icons';

type CardPlayState = 'idle' | 'loading' | 'error';

// Album card: the cover navigates, the artist reference is its own sibling
// link, and the play action loads the album detail before starting playback.
export function AlbumCard({ album }: { album: Album }) {
  const queryClient = useQueryClient();
  const [playState, setPlayState] = useState<CardPlayState>('idle');

  const startAlbum = () => {
    if (playState === 'loading') return;
    setPlayState('loading');
    void queryClient
      .fetchQuery(albumDetailQuery(album.id))
      .then((detail) => {
        if (detail == null || detail.tracks.length === 0) {
          setPlayState('error');
          return;
        }
        player.playTrackList(detail.tracks.map(trackFromApi), 0);
        setPlayState('idle');
      })
      .catch(() => {
        setPlayState('error');
      });
  };

  const label =
    playState === 'loading'
      ? `Loading ${album.name}`
      : playState === 'error'
        ? `Retry playing ${album.name}`
        : `Play ${album.name}`;

  return (
    <div className="cover-card relative" data-testid="album-card" data-album-id={album.id}>
      <Link to="/albums/$albumId" params={{ albumId: album.id }} aria-label={`Open the album ${album.name}`}>
        <div className="cover aspect-square">
          <Artwork opaqueId={album.id} alt={`Cover of ${album.name}`} size={300} className="h-full w-full" />
        </div>
        <p className="mt-3 truncate text-sm font-semibold text-paper">{album.name}</p>
      </Link>
      <p className="truncate text-xs text-paper-dim">
        {album.artistId != null ? (
          <Link to="/artists/$artistId" params={{ artistId: album.artistId }} className="hover:text-brass-300 hover:underline">
            {album.artist}
          </Link>
        ) : (
          album.artist
        )}
        {album.year != null ? <span className="text-paper-faint"> {album.year}</span> : null}
      </p>
      {playState === 'error' ? (
        <p className="mt-1 text-xs text-clay-400" role="status">
          The album could not be loaded. Try again.
        </p>
      ) : null}
      <button
        type="button"
        className="play-fab"
        data-testid="album-card-play"
        aria-label={label}
        disabled={playState === 'loading'}
        onClick={startAlbum}
      >
        <PlayIcon size={20} className={playState === 'loading' ? 'animate-pulse' : undefined} />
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

// A private playlist tile. The artwork of the first entry lends the tile a
// cover when one exists; playlists without entries carry the note glyph.
export function PlaylistCard({ playlist, artworkId }: { playlist: PlaylistSummary; artworkId?: string }) {
  return (
    <Link
      to="/playlists/$playlistId"
      params={{ playlistId: playlist.id }}
      className="cover-card block text-center"
      data-testid="playlist-card"
      data-playlist-id={playlist.id}
    >
      <div className="cover aspect-square">
        <Artwork opaqueId={artworkId} alt={`Playlist ${playlist.name}`} size={300} className="h-full w-full" />
      </div>
      <p className="mt-3 truncate text-sm font-semibold text-paper">{playlist.name}</p>
      <p className="text-xs text-paper-faint">
        {playlist.trackCount} {playlist.trackCount === 1 ? 'track' : 'tracks'}
      </p>
    </Link>
  );
}

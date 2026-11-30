import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { albumDetailQuery } from '../api/queries';
import { player } from './controller';
import { trackFromApi } from './queue';

export function useAlbumPlayback(albumId: string) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');

  async function play() {
    if (status === 'loading') return;
    setStatus('loading');
    try {
      const album = await queryClient.fetchQuery(albumDetailQuery(albumId));
      if (album == null || album.tracks.length === 0) {
        setStatus('error');
        return;
      }
      player.playTrackList(album.tracks.map(trackFromApi), 0);
      setStatus('idle');
    } catch {
      setStatus('error');
    }
  }

  return { status, play };
}

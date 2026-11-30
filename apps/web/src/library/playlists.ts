import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  createPlaylist,
  deletePlaylist,
  renamePlaylist,
  setPlaylistTracks,
  type PlaylistDetail,
} from '../api';
import { apiErrorMessage, playlistDetailQuery, playlistListQuery } from '../api/queries';

// Playlist mutations share one discipline: every edit that changes state
// carries the revision the client last observed, a conflict (409) surfaces
// as recoverable state, and every success writes the fresh server detail
// into the cache so the next edit uses the new revision.

export type PlaylistEditOutcome =
  | { ok: true; detail: PlaylistDetail }
  | { ok: false; conflict: boolean; message: string };

function detailOf(queryClient: QueryClient, playlistId: string): PlaylistDetail | null {
  return queryClient.getQueryData(playlistDetailQuery(playlistId).queryKey) ?? null;
}

async function toOutcome(
  call: () => Promise<{ data?: PlaylistDetail; error?: unknown; response?: Response }>,
): Promise<PlaylistEditOutcome> {
  const { data, error, response } = await call();
  if (response?.status === 409) {
    return { ok: false, conflict: true, message: 'The playlist changed while editing. Reload it and reapply.' };
  }
  if (error != null) {
    return { ok: false, conflict: false, message: apiErrorMessage(error) };
  }
  if (data == null) {
    return { ok: false, conflict: false, message: 'The playlist operation did not return the playlist.' };
  }
  return { ok: true, detail: data };
}

export function useCreatePlaylist() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (name: string): Promise<PlaylistEditOutcome> => {
      const outcome = await toOutcome(() => createPlaylist({ body: { name } }));
      if (outcome.ok) {
        queryClient.setQueryData(playlistDetailQuery(outcome.detail.id).queryKey, outcome.detail);
        void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
      }
      return outcome;
    },
  });
}

// Edits one playlist. The revision always comes from the cached detail, so
// consecutive edits chain on the server state the client has actually seen.
export function usePlaylistEdits(playlistId: string) {
  const queryClient = useQueryClient();
  const writeBack = (detail: PlaylistDetail) => {
    queryClient.setQueryData(playlistDetailQuery(playlistId).queryKey, detail);
    void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
  };

  const rename = useMutation({
    mutationFn: async (name: string): Promise<PlaylistEditOutcome> => {
      const outcome = await toOutcome(() =>
        renamePlaylist({ path: { id: playlistId }, body: { name, revision: detailOf(queryClient, playlistId)?.revision } }),
      );
      if (outcome.ok) writeBack(outcome.detail);
      return outcome;
    },
  });

  const setTracks = useMutation({
    mutationFn: async (trackIds: string[]): Promise<PlaylistEditOutcome> => {
      const outcome = await toOutcome(() =>
        setPlaylistTracks({ path: { id: playlistId }, body: { trackIds, revision: detailOf(queryClient, playlistId)?.revision } }),
      );
      if (outcome.ok) writeBack(outcome.detail);
      return outcome;
    },
  });

  const remove = useMutation({
    mutationFn: async (): Promise<void> => {
      const { error } = await deletePlaylist({ path: { id: playlistId } });
      if (error != null) throw new Error(apiErrorMessage(error));
    },
  });

  return { rename, setTracks, remove, queryClient };
}

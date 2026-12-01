import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createPlaylist,
  deletePlaylist,
  renamePlaylist,
  setPlaylistTracks,
  updatePlaylistOrganization,
  type PlaylistDetail,
} from '../api';
import { apiErrorMessage, meQuery, playlistDetailQuery, playlistListQuery } from '../api/queries';
import i18n from '../i18n';

// Playlist mutations share one discipline: every edit that changes state
// carries the revision the client last observed, a conflict (409) surfaces
// as recoverable state, and every success writes the fresh server detail
// into the cache so the next edit uses the new revision.

export type PlaylistEditOutcome =
  | { ok: true; detail: PlaylistDetail }
  | { ok: false; conflict: boolean; message: string };

async function toOutcome(
  call: () => Promise<{ data?: PlaylistDetail; error?: unknown; response?: Response }>,
): Promise<PlaylistEditOutcome> {
  const { data, error, response } = await call();
  if (response?.status === 409) {
    return { ok: false, conflict: true, message: i18n.t('errors.playlistConflict') };
  }
  if (error != null) {
    return { ok: false, conflict: false, message: apiErrorMessage(error) };
  }
  if (data == null) {
    return { ok: false, conflict: false, message: i18n.t('errors.playlistNoReturn') };
  }
  return { ok: true, detail: data };
}

export function useCreatePlaylist() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (name: string): Promise<PlaylistEditOutcome> => {
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const outcome = await toOutcome(() => createPlaylist({ body: { name } }));
      if (outcome.ok && account != null && account === queryClient.getQueryData(meQuery().queryKey)?.id) {
        queryClient.setQueryData(playlistDetailQuery(outcome.detail.id).queryKey, outcome.detail);
        void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
      }
      return outcome;
    },
  });
}

// Edits one playlist. Every mutating call carries the revision that
// accompanied the rendered list or the draft being edited, not a freshly
// read cache value: a background refetch must never silently upgrade the
// client's observed state. A conflict surfaces as recoverable state and
// every success writes the fresh server detail into the cache so the next
// edit chains on what the client now sees.
export function usePlaylistEdits(playlistId: string) {
  const queryClient = useQueryClient();
  const writeBack = (detail: PlaylistDetail) => {
    queryClient.setQueryData(playlistDetailQuery(playlistId).queryKey, detail);
    void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
  };

  const rename = useMutation({
    mutationFn: async ({ name, revision }: { name: string; revision: string }): Promise<PlaylistEditOutcome> => {
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const outcome = await toOutcome(() => renamePlaylist({ path: { id: playlistId }, body: { name, revision } }));
      if (outcome.ok && account != null && account === queryClient.getQueryData(meQuery().queryKey)?.id) writeBack(outcome.detail);
      return outcome;
    },
  });

  const setTracks = useMutation({
    mutationFn: async ({ trackIds, revision }: { trackIds: string[]; revision: string }): Promise<PlaylistEditOutcome> => {
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const outcome = await toOutcome(() => setPlaylistTracks({ path: { id: playlistId }, body: { trackIds, revision } }));
      if (outcome.ok && account != null && account === queryClient.getQueryData(meQuery().queryKey)?.id) writeBack(outcome.detail);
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

// Organization edits carry no engine revision: they never touch engine
// state, and the server serializes concurrent parent moves itself. A 409
// means a concurrent move won, so the caller reloads and may reapply.
export type PlaylistOrganizationOutcome =
  | { ok: true; detail: PlaylistDetail }
  | { ok: false; conflict: boolean; message: string };

export function usePlaylistOrganization(playlistId: string) {
  const queryClient = useQueryClient();
  const writeBack = (detail: PlaylistDetail) => {
    queryClient.setQueryData(playlistDetailQuery(playlistId).queryKey, detail);
    void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
  };

  return useMutation({
    mutationFn: async ({
      parent,
      tags,
    }: {
      parent: string | null;
      tags: string[];
    }): Promise<PlaylistOrganizationOutcome> => {
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const { data, error, response } = await updatePlaylistOrganization({
        path: { id: playlistId },
        body: { ...(parent != null ? { parent } : {}), tags },
      });
      if (response?.status === 409) {
        return { ok: false, conflict: true, message: i18n.t('errors.playlistOrganizationConflict') };
      }
      if (error != null) {
        return { ok: false, conflict: false, message: apiErrorMessage(error) };
      }
      if (data == null) {
        return { ok: false, conflict: false, message: i18n.t('errors.playlistNoReturn') };
      }
      if (account != null && account === queryClient.getQueryData(meQuery().queryKey)?.id) {
        writeBack(data);
      }
      return { ok: true, detail: data };
    },
  });
}

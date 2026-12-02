import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { Track } from '../api/client/types.gen';
import {
  createPlaylist,
  deletePlaylist,
  renamePlaylist,
  setPlaylistTracks,
  updatePlaylistOrganization,
  type PlaylistDetail,
} from '../api';
import {
  apiErrorMessage,
  meQuery,
  playlistDetailQuery,
  playlistDetailRootKey,
  playlistListQuery,
  playlistTagFilterRootKey,
} from '../api/queries';
import i18n from '../i18n';

// Playlist mutations share one discipline: every edit that changes state
// carries the revision the client last observed, a conflict (409) surfaces
// as recoverable state, and every success writes the fresh server detail
// into the cache so the next edit uses the new revision.

// A failed outcome carries gone when the server answered 404: the playlist
// was deleted underneath the write, which callers recover as a missing
// destination rather than an ordinary failure.
export type PlaylistEditOutcome =
  | { ok: true; detail: PlaylistDetail }
  | { ok: false; conflict: boolean; gone?: true; message: string };

async function toOutcome(
  call: () => Promise<{ data?: PlaylistDetail; error?: unknown; response?: Response }>,
): Promise<PlaylistEditOutcome> {
  const { data, error, response } = await call();
  if (response?.status === 409) {
    return { ok: false, conflict: true, message: i18n.t('errors.playlistConflict') };
  }
  if (response?.status === 404) {
    return { ok: false, conflict: false, gone: true, message: i18n.t('errors.notFound') };
  }
  if (error != null) {
    return { ok: false, conflict: false, message: apiErrorMessage(error) };
  }
  if (data == null) {
    return { ok: false, conflict: false, message: i18n.t('errors.playlistNoReturn') };
  }
  return { ok: true, detail: data };
}

// Every successful playlist write refreshes the views that project playlist
// state: the Library list, the tag-filter results whose matching playlists
// or combined tracks changed, and the details of playlists whose nesting
// projection changed. The edited playlist itself is written back from the
// response, so it is not invalidated.
function invalidatePlaylistProjections(
  queryClient: QueryClient,
  related: { parentIds?: Array<string | null | undefined> },
): void {
  void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
  void queryClient.invalidateQueries({ queryKey: playlistTagFilterRootKey });
  for (const parentId of related.parentIds ?? []) {
    if (parentId == null) continue;
    void queryClient.invalidateQueries({ queryKey: playlistDetailQuery(parentId).queryKey });
  }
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
    // The parent detail nests this playlist as a child row, so renames and
    // track edits change what it shows.
    invalidatePlaylistProjections(queryClient, { parentIds: [detail.parentId] });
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
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const { error } = await deletePlaylist({ path: { id: playlistId } });
      if (error != null) throw new Error(apiErrorMessage(error));
      if (account == null || account !== queryClient.getQueryData(meQuery().queryKey)?.id) return;
      // The deleted playlist's own cache entry goes away entirely, so a
      // return to its route refetches instead of rendering a ghost. Its
      // former parent and every detached child are not knowable from the
      // stale cache alone, so all playlist details refetch.
      queryClient.removeQueries({ queryKey: playlistDetailQuery(playlistId).queryKey });
      void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
      void queryClient.invalidateQueries({ queryKey: playlistTagFilterRootKey });
      void queryClient.invalidateQueries({ queryKey: playlistDetailRootKey });
    },
  });

  return { rename, setTracks, remove, queryClient };
}

// Local track search inside one loaded playlist ----------------------------

// Search folding shared by the query and the searched text: compatibility
// decomposition folds visually equivalent forms (ligatures, fullwidth
// letters), stripping combining marks folds accents, lowercasing folds
// case. "Cafe" therefore matches "Café" and "ﬁne" matches "fine".
export function foldSearchText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export interface PlaylistTrackMatch {
  track: Track;
  // Zero-based position inside the loaded playlist. Callers keep the row's
  // positional identity through the filter, so playback and edits still
  // address the original occurrence.
  position: number;
}

// Matches loaded entries whose title, artist or album carries the query as
// a folded substring, keeping playlist order and every repeated occurrence
// as its own match. Fields stay separated so a query cannot span them. A
// query that folds to nothing (blank or whitespace-only) answers null so
// the caller keeps the unfiltered list.
export function matchPlaylistTracks(tracks: Track[], query: string): PlaylistTrackMatch[] | null {
  const needle = foldSearchText(query.trim());
  if (needle.length === 0) return null;
  const matches: PlaylistTrackMatch[] = [];
  tracks.forEach((track, position) => {
    const haystack = foldSearchText(`${track.title}\n${track.artist}\n${track.album}`);
    if (haystack.includes(needle)) matches.push({ track, position });
  });
  return matches;
}

// Organization edits carry no engine revision: they never touch engine
// state, and the server serializes concurrent parent moves itself. A 409
// means a concurrent move won, so the caller reloads and may reapply.
export type PlaylistOrganizationOutcome =
  | { ok: true; detail: PlaylistDetail }
  | { ok: false; conflict: boolean; message: string };

export function usePlaylistOrganization(playlistId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      parent,
      tags,
    }: {
      parent: string | null;
      tags: string[];
    }): Promise<PlaylistOrganizationOutcome> => {
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      const formerParent = queryClient.getQueryData(playlistDetailQuery(playlistId).queryKey)?.parentId ?? null;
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
        queryClient.setQueryData(playlistDetailQuery(playlistId).queryKey, data);
        // The former and the new parent both project this playlist as a
        // child row; both refetch so neither keeps a stale nesting.
        invalidatePlaylistProjections(queryClient, { parentIds: [formerParent, parent] });
      }
      return { ok: true, detail: data };
    },
  });
}

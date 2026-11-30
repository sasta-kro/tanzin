import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { likeTrack, unlikeTrack, type Track } from '../api';
import { likedTracksQuery, meQuery } from '../api/queries';

// The liked state of the signed-in account. The engine is authoritative;
// toggles update the shared cache optimistically and reconcile by refetch
// when the engine disagrees.
export function useLikedTrackIds(): Set<string> {
  const likes = useQuery(likedTracksQuery());
  return new Set((likes.data ?? []).map((track) => track.id));
}

interface LikeToggleArgs {
  trackId: string;
  // The desired state after the toggle.
  liked: boolean;
  // Full track object when available, so a like can appear in the shared
  // list without waiting for the refetch.
  track?: Track;
}

export function useLikeToggle(): {
  toggle: (args: LikeToggleArgs) => void;
  pendingIds: Set<string>;
} {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async ({ trackId, liked }: LikeToggleArgs) => {
      if (liked) {
        const { error } = await likeTrack({ path: { trackId } });
        if (error != null) throw new Error('like failed');
      } else {
        const { error } = await unlikeTrack({ path: { trackId } });
        if (error != null) throw new Error('unlike failed');
      }
    },
    onMutate: async ({ trackId, liked, track }) => {
      const key = likedTracksQuery().queryKey;
      const account = queryClient.getQueryData(meQuery().queryKey)?.id;
      await queryClient.cancelQueries({ queryKey: key });
      if (account == null || account !== queryClient.getQueryData(meQuery().queryKey)?.id) return;
      const previous = queryClient.getQueryData(key);
      queryClient.setQueryData<Track[]>(key, (old) => {
        const tracks = old ?? [];
        if (liked) {
          if (track != null && !tracks.some((entry) => entry.id === trackId)) {
            return [track, ...tracks];
          }
          return tracks;
        }
        return tracks.filter((entry) => entry.id !== trackId);
      });
      return { account, previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous !== undefined && context.account === queryClient.getQueryData(meQuery().queryKey)?.id) {
        queryClient.setQueryData(likedTracksQuery().queryKey, context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: likedTracksQuery().queryKey });
    },
  });
  return {
    toggle: (args) => mutation.mutate(args),
    pendingIds: new Set(mutation.variables != null ? [mutation.variables.trackId] : []),
  };
}

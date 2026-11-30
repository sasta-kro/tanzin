import { useQuery } from '@tanstack/react-query';
import { likedTracksQuery } from '../api/queries';
import { player } from '../player/controller';
import { trackFromApi } from '../player/queue';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SkeletonRows } from '../components/states';
import { HeartIcon, PlayIcon, ShuffleIcon } from '../components/icons';

// Liked tracks of the signed-in account, newest liked first, straight from
// the music engine under the mapped owner.
export function LikedPage() {
  const liked = useQuery(likedTracksQuery());
  const tracks = liked.data ?? [];
  const metas = tracks.map(trackFromApi);

  return (
    <div className="space-y-8">
      <header className="flex flex-col items-start gap-6 sm:flex-row sm:items-end">
        <div className="cover flex h-44 w-44 shrink-0 items-center justify-center rounded-[10px] bg-brass-400/15 text-brass-300">
          <HeartIcon size={44} filled />
        </div>
        <div className="min-w-0">
          <p className="overline">Private library</p>
          <h1 className="display mt-1 text-4xl text-paper sm:text-5xl">Liked tracks</h1>
          <p className="mt-2 text-sm text-paper-dim">
            {tracks.length === 0
              ? 'Nothing liked yet'
              : `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`}
          </p>
          {tracks.length > 0 ? (
            <div className="mt-5 flex items-center gap-3">
              <button
                type="button"
                className="btn btn-brass"
                data-testid="play-liked"
                onClick={() => player.playTrackList(metas, 0)}
              >
                <PlayIcon size={16} />
                Play
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="shuffle-liked"
                aria-label="Play liked tracks shuffled"
                onClick={() => {
                  player.playTrackList(metas, 0);
                  player.toggleShuffle();
                }}
              >
                <ShuffleIcon size={16} />
                Shuffle
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {liked.isPending ? (
        <SkeletonRows count={5} />
      ) : liked.isError ? (
        <ErrorState message={liked.error.message} onRetry={() => void liked.refetch()} />
      ) : tracks.length === 0 ? (
        <EmptyState
          title="No liked tracks yet"
          hint="Use the heart on any track row to keep it here. Likes belong to this account only."
        />
      ) : (
        <section aria-label="Liked tracks">
          <TrackList tracks={tracks} context={{ label: 'Liked tracks' }} showAlbumColumn />
        </section>
      )}
    </div>
  );
}

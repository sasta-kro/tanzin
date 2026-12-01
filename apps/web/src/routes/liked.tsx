import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { likedTracksQuery } from '../api/queries';
import { player } from '../player/controller';
import { trackFromApi } from '../player/queue';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SkeletonRows } from '../components/states';
import { HeartIcon, PlayIcon, ShuffleIcon } from '../components/icons';

// Liked tracks of the signed-in account, newest liked first, straight from
// the music engine under the mapped owner.
export function LikedPage() {
  const { t } = useTranslation();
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

          <h1 className="display mt-1 text-4xl text-paper sm:text-5xl">{t('liked.title')}</h1>
          <p className="mt-2 text-sm text-paper-dim">
            {tracks.length === 0 ? t('liked.nothingLiked') : t('liked.tracks', { count: tracks.length })}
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
                {t('common.play')}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="shuffle-liked"
                aria-label={t('liked.playShuffled')}
                onClick={() => {
                  player.playTrackList(metas, 0);
                  player.toggleShuffle();
                }}
              >
                <ShuffleIcon size={16} />
                {t('common.shuffle')}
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
          title={t('liked.empty')}
          hint={t('liked.emptyHint')}
        />
      ) : (
        <section aria-label={t('liked.title')}>
          <TrackList tracks={tracks} context={{ label: t('liked.title') }} showAlbumColumn />
        </section>
      )}
    </div>
  );
}

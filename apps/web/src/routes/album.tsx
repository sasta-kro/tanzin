import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { albumDetailQuery } from '../api/queries';
import { player } from '../player/controller';
import { playSelectionShuffled } from '../library/playback';
import { trackFromApi } from '../player/queue';
import { Artwork } from '../components/Artwork';
import { TrackList } from '../components/TrackList';
import { Tooltip } from '../components/Tooltip';
import { ErrorState, SkeletonRows } from '../components/states';
import { PlayIcon, PlusIcon, ShuffleIcon } from '../components/icons';

export function AlbumPage({ albumId }: { albumId: string }) {
  const { t } = useTranslation();
  const album = useQuery(albumDetailQuery(albumId));

  if (album.isPending) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
          <div className="skeleton h-52 w-52 rounded-[10px]" />
          <div className="space-y-3">
            <div className="skeleton h-4 w-16" />
            <div className="skeleton h-10 w-64" />
            <div className="skeleton h-4 w-40" />
          </div>
        </div>
        <SkeletonRows count={5} />
      </div>
    );
  }
  if (album.isError || album.data == null) {
    return (
      <ErrorState
        message={album.error?.message ?? t('album.unavailable')}
        onRetry={() => void album.refetch()}
      />
    );
  }

  const detail = album.data;
  const metas = detail.tracks.map(trackFromApi);
  const totalMs = detail.tracks.reduce((sum, track) => sum + track.durationMs, 0);
  const minutes = Math.round(totalMs / 60000);

  return (
    <div className="space-y-8">
      <header className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
        <div className="cover h-52 w-52 shrink-0" data-testid="album-hero-artwork">
          <Artwork opaqueId={detail.id} alt={t('album.coverOf', { name: detail.name })} size={600} className="h-full w-full" />
        </div>
        <div className="min-w-0 text-center sm:text-left">
          <h1 className="display mt-1 text-4xl text-paper sm:text-5xl" data-testid="album-title">
            {detail.name}
          </h1>
          <p className="mt-2 text-sm text-paper-dim">
            {detail.artistId != null ? (
              <Link to="/artists/$artistId" params={{ artistId: detail.artistId }} className="font-semibold text-brass-300 hover:underline">
                {detail.artist}
              </Link>
            ) : (
              <span className="font-semibold text-paper">{detail.artist}</span>
            )}
            {detail.year != null ? <span> {detail.year}</span> : null}
            <span className="text-paper-faint">
              {' '}
              {t('album.tracks', { count: detail.tracks.length })}
              {minutes > 0 ? `, ${t('album.minutes', { count: minutes })}` : ''}
            </span>
          </p>
          <div className="mt-5 flex items-center justify-center gap-3 sm:justify-start">
            <button
              type="button"
              className="btn btn-brass"
              data-testid="play-album"
              disabled={detail.tracks.length === 0}
              onClick={() => player.playTrackList(metas, 0)}
            >
              <PlayIcon size={16} />
              {t('album.playAlbum')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="shuffle-album"
              disabled={detail.tracks.length === 0}
              aria-label={t('album.playShuffled', { name: detail.name })}
              onClick={() => playSelectionShuffled(metas)}
            >
              <ShuffleIcon size={16} />
              {t('common.shuffle')}
            </button>
            <Tooltip label={t('album.addToQueue')}>
              <button
                type="button"
                className="icon-btn"
                data-testid="album-add-to-queue"
                disabled={detail.tracks.length === 0}
                aria-label={t('album.addAllToQueue', { name: detail.name })}
                onClick={() => {
                  metas.forEach((meta) => player.queueTrackLast(meta));
                }}
              >
                <PlusIcon size={17} />
              </button>
            </Tooltip>
          </div>
        </div>
      </header>

      <section aria-label={t('album.tracksOf', { name: detail.name })}>
        <TrackList tracks={detail.tracks} context={{ label: detail.name }} />
      </section>
    </div>
  );
}

import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { Artwork } from '../components/Artwork';
import { SeekBar, TransportControls, VolumeControl } from '../components/controls';
import { QueueList } from '../components/QueueList';
import { EmptyState, SectionHeader } from '../components/states';
import { PlaybackError } from '../components/PlayerBar';
import { DeliveryStatus } from '../components/DeliveryStatus';
import { LyricsPanel } from '../components/LyricsPanel';
import { TrackLikeButton } from '../components/TrackLikeButton';
import { LyricsIcon } from '../components/icons';

function prefersReducedMotion(): boolean {
  if (typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Now playing: the full playback surface with the editable queue beneath
// it. The hero stays compact on phones so the current lyric stays reachable,
// and the jump control brings the inline lyrics into view directly.
export function NowPlayingPage() {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);

  const showLyrics = () => {
    document.getElementById('now-playing-lyrics')?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
  };

  return (
    <div className="space-y-4 sm:space-y-8">
      <h1 className="display text-3xl text-paper sm:text-4xl">{t('queue.title')}</h1>

      {entry == null ? (
        <EmptyState
          title={t('queue.empty')}
          hint={t('queue.emptyHint')}
        />
      ) : (
        <section className="flex flex-col items-center gap-4 md:flex-row md:gap-9" data-testid="now-playing-hero">
          <div className="cover w-full max-w-44 shrink-0 sm:max-w-60 md:max-w-72">
            <Artwork
              opaqueId={entry.track.albumId ?? entry.track.id}
              alt={t('queue.artworkFor', { title: entry.track.title })}
              size={600}
              className="aspect-square h-full w-full"
            />
          </div>
          <div className="w-full min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1">
              <h2 className="display truncate text-2xl text-paper sm:text-3xl" data-testid="now-playing-title">
                {entry.track.title}
              </h2>
              <TrackLikeButton track={entry.track} size={18} />
            </div>
            <p className="mt-1 text-sm text-paper-dim">
              {entry.track.artistId != null ? (
                <Link to="/artists/$artistId" params={{ artistId: entry.track.artistId }} className="text-brass-300 hover:underline">
                  {entry.track.artist}
                </Link>
              ) : (
                entry.track.artist
              )}
            </p>
            {entry.track.albumId != null ? (
              <Link to="/albums/$albumId" params={{ albumId: entry.track.albumId }} className="text-sm text-paper-dim hover:underline">
                {entry.track.album === entry.track.title ? t('queue.viewAlbum') : entry.track.album ?? t('queue.viewAlbum')}
              </Link>
            ) : null}
            <DeliveryStatus className="mt-2" />
            <div className="mt-4 md:mt-6">
              <SeekBar testid="seek-lg" large />
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-4 md:mt-4 md:justify-start md:gap-6">
              <TransportControls size="lg" />
              <div className="hidden sm:block">
                <VolumeControl />
              </div>
            </div>
            <div className="mt-4 flex justify-center md:justify-start">
              <button
                type="button"
                className="btn btn-ghost px-3 py-1.5 text-xs"
                data-testid="show-lyrics"
                onClick={showLyrics}
              >
                <LyricsIcon size={16} />
                {t('lyrics.jump')}
              </button>
            </div>
            <PlaybackError className="mt-4" />
          </div>
        </section>
      )}

      {entry != null ? <LyricsPanel /> : null}

      {queue.entries.length > 0 ? (
        <section aria-labelledby="queue-heading">
          <SectionHeader
            title={t('queue.queueRegion')}
            id="queue-heading"
            action={
              <button
                type="button"
                className="btn btn-ghost px-3 py-1 text-xs"
                data-testid="clear-queue"
                onClick={() => player.clearQueue()}
              >
                {t('queue.clear')}
              </button>
            }
          />
          <QueueList />
        </section>
      ) : null}
    </div>
  );
}

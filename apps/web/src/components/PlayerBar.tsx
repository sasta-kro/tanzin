import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import type { PlaybackStatus } from '../player/store';
import { trackDeliveryQuery } from '../api/queries';
import { supportedSourceFormats } from '../player/capabilities';
import { Artwork } from './Artwork';
import { PlayPauseButton, SeekBar, TransportControls, VolumeControl } from './controls';
import { NextIcon, QueueIcon } from './icons';

const STATUS_TEXT: Record<PlaybackStatus, string> = {
  idle: 'Nothing playing',
  loading: 'Loading',
  buffering: 'Buffering',
  playing: 'Playing',
  paused: 'Paused',
  error: 'Playback failed',
};

function useNowPlaying() {
  const queue = playerStore((state) => state.queue);
  const status = playerStore((state) => state.status);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);
  return { entry, status };
}

// The busy variant needs a fresh capacity reading at failure time, so the
// delivery query overrides its staleness here. A retry remounts this panel
// and re-reads the conversion state.
export function PlaybackError({ className = '' }: { className?: string }) {
  const error = playerStore((state) => state.error);
  const status = playerStore((state) => state.status);
  const { entry } = useNowPlaying();
  const quality = playerStore((state) => state.quality);
  const delivery = useQuery({
    ...trackDeliveryQuery(entry?.track.id ?? '', quality, supportedSourceFormats()),
    enabled: status === 'error' && entry != null,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: 1,
  });

  if (status !== 'error' || error == null) return null;
  const busy =
    delivery.data != null &&
    delivery.data.delivery === 'converted' &&
    delivery.data.conversionsActive >= delivery.data.conversionsLimit;
  const message = busy ? 'Conversion is busy. Retry shortly.' : error;
  return (
    <div
      className={`panel flex items-center justify-between gap-3 border-clay-400/40 px-3 py-2 text-xs text-paper-dim ${className}`}
      role="status"
      data-testid="playback-error"
    >
      <span data-testid={busy ? 'playback-error-busy' : 'playback-error-message'}>{message}</span>
      <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={() => player.retry()}>
        Retry
      </button>
    </div>
  );
}

function CompactProgress() {
  const position = playerStore((state) => state.positionMs);
  const duration = playerStore((state) => state.durationMs);
  const fill = duration > 0 ? Math.min(100, position / duration * 100) : 0;
  return <div className="compact-progress" aria-hidden="true"><span style={{ ['--fill' as string]: `${fill}%` }} /></div>;
}

// Persistent player. One bar in the DOM on desktop, a compact strip on
// mobile; the single audio element underneath is shared by both.
export function PlayerBar() {
  const { entry, status } = useNowPlaying();
  if (entry == null) return null;

  return (
    <div className="player-dock theme-chrome" data-testid="player-bar">
      <PlaybackError />
      <div className="hidden grid-cols-[1fr_minmax(18rem,2fr)_1fr] items-center gap-3 px-5 py-2.5 md:grid" data-testid="player-bar-desktop">
        <div className="flex min-w-0 items-center gap-3">
          <div className="cover h-12 w-12 shrink-0">
            <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-paper">{entry.track.title}</p>
            <p className="truncate text-xs text-paper-dim">
              {entry.track.artist}
            </p>
          </div>
          <span className="sr-only" data-testid="player-status">{STATUS_TEXT[status]}</span>
        </div>
        <div className="mx-auto flex w-full max-w-xl min-w-0 flex-col items-center">
          <TransportControls />
          <SeekBar testid="seek" />
        </div>
        <div className="flex items-center justify-end gap-2">
          <Link
            to="/queue"
            className="icon-btn"
            data-testid="open-queue"
            aria-label="Open now playing and queue"
            title="Queue"
          >
            <QueueIcon />
          </Link>
          <VolumeControl />
        </div>
      </div>

      <div className="compact-dock md:hidden">
        <div className="flex items-center gap-1 px-2 py-1" data-testid="compact-player">
          <Link
            to="/queue"
            className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1 pr-1"
            aria-label={`Open now playing: ${entry.track.title} by ${entry.track.artist}`}
          >
            <div className="cover h-11 w-11 shrink-0">
              <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
            </div>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold text-paper">{entry.track.title}</span>
              <span className="block truncate text-xs text-paper-dim">{entry.track.artist}</span>
            </span>
          </Link>
          <PlayPauseButton testid="play-pause-compact" />
          <button
            type="button"
            data-testid="next-compact"
            aria-label="Next track"
            onClick={() => player.next()}
            className="icon-btn compact-next shrink-0"
          >
            <NextIcon size={18} />
          </button>
        </div>
        <CompactProgress />
      </div>
    </div>
  );
}

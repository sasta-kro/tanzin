import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import type { PlaybackStatus } from '../player/store';
import { currentEntry } from '../player/queue';
import { trackDeliveryQuery } from '../api/queries';
import { supportedSourceFormats } from '../player/capabilities';
import { Artwork } from './Artwork';
import { PlayPauseButton, SeekBar, TransportControls, VolumeControl } from './controls';
import { Tooltip } from './Tooltip';
import { TrackLikeButton } from './TrackLikeButton';
import { LyricsIcon, NextIcon, QueueIcon } from './icons';

const STATUS_KEYS: Record<PlaybackStatus, string> = {
  idle: 'player.nothingPlaying',
  loading: 'player.loading',
  buffering: 'player.buffering',
  playing: 'player.playing',
  paused: 'player.paused',
  error: 'player.playbackFailed',
};

function useNowPlaying() {
  const queue = playerStore((state) => state.queue);
  const status = playerStore((state) => state.status);
  const entry = currentEntry(queue);
  return { entry, status };
}

// The busy variant needs a fresh capacity reading at failure time, so the
// delivery query overrides its staleness here. A retry remounts this panel
// and re-reads the conversion state.
export function PlaybackError({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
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
  // The store holds a stable message code, so the message follows the
  // active language even while the error stays on screen.
  const message = busy ? t('player.conversionBusy') : t(error, { defaultValue: error });
  return (
    <div
      className={`panel flex flex-wrap items-center justify-between gap-3 border-clay-400/40 px-3 py-2 text-xs text-paper-dim ${className}`}
      role="status"
      data-testid="playback-error"
    >
      <span data-testid={busy ? 'playback-error-busy' : 'playback-error-message'}>{message}</span>
      <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={() => player.retry()}>
        {t('common.retry')}
      </button>
    </div>
  );
}

// Linked-tab playback notices: where the shared audio currently lives, an
// in-flight handoff, and a failed handoff with its retry path.
export function LinkPlaybackStatus({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const link = playerStore((state) => state.link);
  if (link.mode !== 'linked') return null;
  if (link.handoff === 'pending') {
    return (
      <div className={`panel px-3 py-2 text-xs text-paper-dim ${className}`} role="status" data-testid="link-handoff-pending">
        {t('tabPlayback.handoffPending')}
      </div>
    );
  }
  if (link.handoff === 'failed') {
    return (
      <div className={`panel px-3 py-2 text-xs text-paper-dim ${className}`} role="alert" data-testid="link-handoff-failed">
        {t('tabPlayback.handoffFailed')}
      </div>
    );
  }
  if (link.remoteAudio) {
    return (
      <div className={`panel px-3 py-2 text-xs text-paper-dim ${className}`} role="status" data-testid="remote-audio-note">
        {t('tabPlayback.remoteAudio')}
      </div>
    );
  }
  return null;
}

function CompactProgress() {
  const position = playerStore((state) => state.positionMs);
  const duration = playerStore((state) => state.durationMs);
  const fill = duration > 0 ? Math.min(100, position / duration * 100) : 0;
  return <div className="compact-progress" aria-hidden="true"><span style={{ ['--fill' as string]: `${fill}%` }} /></div>;
}

// Persistent player. One bar in the DOM on desktop, a compact strip on
// mobile; the single audio element underneath is shared by both. The dock
// also carries the browsing lyrics toggle and the current-track like, both
// of which stay reachable on every route that shows the dock. The artwork
// and title lead to the song page while the explicit queue control keeps
// Now Playing one tap away, so neither navigation disturbs playback.
export function PlayerBar({
  lyricsPane,
}: {
  // When the viewport fits the browsing pane the control toggles it;
  // otherwise it hands off to the inline Now Playing lyrics.
  lyricsPane?: { available: boolean; open: boolean; onToggle: () => void };
}) {
  const { t } = useTranslation();
  const { entry, status } = useNowPlaying();
  if (entry == null) return null;

  return (
    <div className="player-dock theme-chrome" data-testid="player-bar">
      <PlaybackError />
      <LinkPlaybackStatus />
      <div className="dock-center hidden grid-cols-[1fr_minmax(18rem,2fr)_1fr] items-center gap-3 px-5 py-2.5 md:grid" data-testid="player-bar-desktop">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            to="/tracks/$trackId"
            params={{ trackId: entry.track.id }}
            className="cover block h-12 w-12 shrink-0"
            aria-label={t('tracks.openDetails', { title: entry.track.title })}
            data-testid="dock-track-artwork"
          >
            <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
          </Link>
          <div className="min-w-0">
            <p className="truncate text-[0.9375rem] font-semibold text-paper">
              <Link
                to="/tracks/$trackId"
                params={{ trackId: entry.track.id }}
                className="hover:text-brass-300 hover:underline"
                data-testid="dock-track-title"
              >
                {entry.track.title}
              </Link>
            </p>
            <p className="truncate text-[0.8125rem] text-paper-dim">
              {entry.track.artist}
            </p>
          </div>
          <TrackLikeButton track={entry.track} size={16} />
          <span className="sr-only" data-testid="player-status">{t(STATUS_KEYS[status])}</span>
        </div>
        <div className="mx-auto flex w-full max-w-xl min-w-0 flex-col items-center gap-3">
          <TransportControls />
          <SeekBar testid="seek" />
        </div>
        <div className="flex items-center justify-end gap-2">
          {lyricsPane != null && lyricsPane.available ? (
            <Tooltip label={t('lyrics.title')}>
              <button
                type="button"
                className="icon-btn"
                data-testid="lyrics-toggle"
                aria-pressed={lyricsPane.open}
                aria-label={t('lyrics.title')}
                onClick={lyricsPane.onToggle}
              >
                <LyricsIcon size={20} />
              </button>
            </Tooltip>
          ) : (
            <Tooltip label={t('lyrics.openInNowPlaying')}>
              <Link
                to="/queue"
                hash="now-playing-lyrics"
                hashScrollIntoView={false}
                className="icon-btn"
                data-testid="lyrics-in-now-playing"
                aria-label={t('lyrics.openInNowPlaying')}
              >
                <LyricsIcon size={20} />
              </Link>
            </Tooltip>
          )}
          <Tooltip label={t('shell.openQueueTitle')}>
            <Link
              to="/queue"
              className="icon-btn"
              data-testid="open-queue"
              aria-label={t('shell.openQueue')}
            >
              <QueueIcon size={20} />
            </Link>
          </Tooltip>
          <VolumeControl />
        </div>
      </div>

      <div className="compact-dock md:hidden">
        <div className="flex items-center gap-1 px-2 py-1" data-testid="compact-player">
          <Link
            to="/tracks/$trackId"
            params={{ trackId: entry.track.id }}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1 pr-1"
            aria-label={t('tracks.openDetails', { title: entry.track.title })}
            data-testid="compact-track-link"
          >
            <div className="cover h-11 w-11 shrink-0">
              <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
            </div>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold text-paper">{entry.track.title}</span>
              <span className="block truncate text-xs text-paper-dim">{entry.track.artist}</span>
            </span>
          </Link>
          <TrackLikeButton track={entry.track} size={17} />
          <PlayPauseButton testid="play-pause-compact" />
          <button
            type="button"
            data-testid="next-compact"
            aria-label={t('shell.nextTrack')}
            onClick={() => player.next()}
            className="icon-btn compact-next shrink-0"
          >
            <NextIcon size={18} />
          </button>
          <Tooltip label={t('shell.openQueueTitle')}>
            <Link
              to="/queue"
              className="icon-btn compact-queue shrink-0"
              data-testid="compact-open-queue"
              aria-label={t('shell.openQueue')}
            >
              <QueueIcon size={20} />
            </Link>
          </Tooltip>
        </div>
        <CompactProgress />
      </div>
    </div>
  );
}

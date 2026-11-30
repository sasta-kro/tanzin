import { Link } from '@tanstack/react-router';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import type { PlaybackStatus } from '../player/store';
import { Artwork } from './Artwork';
import { SeekBar, TransportControls, VolumeControl } from './controls';
import { QueueIcon } from './icons';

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
  const error = playerStore((state) => state.error);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);
  return { entry, status, error };
}

function PlaybackError() {
  const error = playerStore((state) => state.error);
  const status = playerStore((state) => state.status);
  if (status !== 'error' || error == null) return null;
  return (
    <div
      className="panel flex items-center justify-between gap-3 border-clay-400/40 px-3 py-2 text-xs text-paper-dim"
      role="status"
      data-testid="playback-error"
    >
      <span className="truncate">{error}</span>
      <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={() => player.retry()}>
        Retry
      </button>
    </div>
  );
}

// Persistent player. One bar in the DOM on desktop, a compact strip on
// mobile; the single audio element underneath is shared by both.
export function PlayerBar() {
  const { entry, status, error } = useNowPlaying();
  if (entry == null) return null;

  return (
    <div className="border-t border-white/8 bg-ink-900/95 backdrop-blur" data-testid="player-bar">
      <PlaybackError />
      <div className="hidden items-center gap-4 px-4 py-2 md:flex" data-testid="player-bar-desktop">
        <div className="flex min-w-0 items-center gap-3" style={{ flexBasis: '26%' }}>
          <div className="cover h-12 w-12 shrink-0">
            <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-paper">{entry.track.title}</p>
            <p className="truncate text-xs text-paper-dim">
              {entry.track.artist}
              {entry.track.album != null ? <span className="text-paper-faint"> from {entry.track.album}</span> : null}
            </p>
          </div>
          <span className="sr-only" data-testid="player-status">{STATUS_TEXT[status]}</span>
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
          <TransportControls />
          <SeekBar testid="seek" />
        </div>
        <div className="flex items-center justify-end gap-2" style={{ flexBasis: '26%' }}>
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

      <div className="flex items-center gap-1 px-3 py-2 md:hidden" data-testid="compact-player">
        <Link
          to="/queue"
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1 pr-1"
          aria-label={`Now playing: ${entry.track.title} by ${entry.track.artist}. Open now playing`}
        >
          <div className="cover h-11 w-11 shrink-0">
            <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
          </div>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-paper">{entry.track.title}</span>
            <span className="block truncate text-xs text-paper-dim">{entry.track.artist}</span>
          </span>
        </Link>
        <button
          type="button"
          data-testid="play-pause-compact"
          aria-label={status === 'playing' || status === 'loading' || status === 'buffering' ? 'Pause' : 'Play'}
          onClick={() => player.togglePlayPause()}
          className="icon-btn text-paper"
        >
          {status === 'playing' || status === 'loading' || status === 'buffering' ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <rect x="7" y="5" width="3.6" height="14" rx="1.2" />
              <rect x="13.4" y="5" width="3.6" height="14" rx="1.2" />
            </svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M8 5.5v13a.6.6 0 0 0 .92.5l10-6.5a.6.6 0 0 0 0-1L8.92 5A.6.6 0 0 0 8 5.5Z" />
            </svg>
          )}
        </button>
        <button
          type="button"
          data-testid="next-compact"
          aria-label="Next track"
          onClick={() => player.next()}
          className="icon-btn text-paper-dim"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M5 6.7v10.6a.6.6 0 0 0 .93.5l8-5.3a.6.6 0 0 0 0-1l-8-5.3A.6.6 0 0 0 5 6.7Z" />
            <rect x="16.4" y="5.5" width="2.6" height="13" rx="1.1" />
          </svg>
        </button>
      </div>
      {error != null && status === 'error' ? (
        <span className="sr-only" role="status">{error}</span>
      ) : null}
    </div>
  );
}

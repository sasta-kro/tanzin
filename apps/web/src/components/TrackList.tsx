import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { trackFromApi } from '../player/queue';
import type { Track } from '../api/client/types.gen';
import { formatMs } from '../lib/format';
import { PlayingIndicator } from './controls';
import { Tooltip } from './Tooltip';
import { TrackLikeButton } from './TrackLikeButton';
import { TrackAddToPlaylistButton } from './TrackAddToPlaylistButton';
import { TrackRowMenu } from './TrackRowMenu';
import { PlayNextIcon, PlayIcon, PlusIcon } from './icons';

interface TrackListProps {
  tracks: Track[];
  // Present when the rows belong to a playable collection, so row and
  // header playback share the same queue context.
  context?: { label: string };
  showAlbumColumn?: boolean;
  showIndex?: boolean;
  // Extra controls rendered at the end of each row, before the duration.
  rowActions?: (track: Track, index: number) => ReactNode;
  // When the rendered rows filter a larger playable collection, origin
  // carries that collection and each rendered row's position inside it:
  // row Play starts the full collection at the row's own occurrence, the
  // position column shows that original position, and rowActions receive
  // it so positional edits address the correct occurrence.
  origin?: { tracks: Track[]; positions: number[] };
  // Optional hook for the row's own destination: it fires when the title
  // link opens the song page, not for the artist, album or playback
  // controls beside it, so callers can distinguish an explicit selection
  // from incidental row activity.
  onRowOpen?: (track: Track) => void;
}

// Shared track row. The title navigates to the song page while the row
// keeps its own Play control and artist or album destinations, so opening
// a song page never disturbs playback. Below the md breakpoint the queue
// and playlist actions collapse behind the compact row menu so narrow rows
// keep a readable title; every earlier behavior stays reachable.
export function TrackList({ tracks, context, showAlbumColumn = false, showIndex = true, rowActions, origin, onRowOpen }: TrackListProps) {
  const { t } = useTranslation();
  const currentUid = playerStore((state) => state.queue.currentUid);
  const entries = playerStore((state) => state.queue.entries);
  const current = entries.find((entry) => entry.uid === currentUid);
  const currentTrackIdLoaded = current?.track.id;

  const metas = tracks.map(trackFromApi);
  const playbackMetas = origin != null && origin.tracks !== tracks ? origin.tracks.map(trackFromApi) : metas;
  const wrapActions = rowActions != null;

  return (
    <div role="list" aria-label={context?.label ?? t('tracks.region')} className="divide-y divide-white/5">
      {tracks.map((track, index) => {
        const meta = metas[index];
        const position = origin?.positions[index] ?? index;
        const isCurrent = currentTrackIdLoaded === track.id;
        return (
          <div
            role="listitem"
            key={`${track.id}-${position}`}
            data-testid="track-row"
            data-track-id={track.id}
            className={`row-hover group flex items-center gap-3 rounded-lg px-2 py-2 ${wrapActions ? 'max-sm:flex-wrap max-sm:gap-y-0' : ''} ${isCurrent ? 'text-brass-300' : ''}`}
          >
            {showIndex ? (
              <span className="timecode w-6 text-right" aria-hidden>
                {isCurrent ? <PlayingIndicator /> : origin != null ? position + 1 : track.trackNumber ?? index + 1}
              </span>
            ) : null}
            <Tooltip label={t('tracks.playTrack', { title: track.title })}>
              <button
                type="button"
                className="icon-btn opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100"
                aria-label={t('tracks.playTrack', { title: track.title })}
                onClick={() => {
                  if (context != null) {
                    player.playTrackList(playbackMetas, position);
                  } else {
                    player.playTrackList([meta], 0);
                  }
                }}
              >
                <PlayIcon size={16} />
              </button>
            </Tooltip>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[0.9375rem] font-semibold text-paper">
                <Link
                  to="/tracks/$trackId"
                  params={{ trackId: track.id }}
                  className="hover:text-brass-300 hover:underline"
                  data-testid="track-row-title"
                  onClick={() => onRowOpen?.(track)}
                >
                  {track.title}
                </Link>
              </p>
              <p className="truncate text-[0.8125rem] text-paper-dim">
                {track.artistId != null ? (
                  <Link
                    to="/artists/$artistId"
                    params={{ artistId: track.artistId }}
                    className="hover:text-brass-300 hover:underline"
                  >
                    {track.artist}
                  </Link>
                ) : (
                  track.artist
                )}
              </p>
            </div>
            {showAlbumColumn && track.albumId != null ? (
              <div className="hidden min-w-0 flex-1 md:block">
                <Link
                  to="/albums/$albumId"
                  params={{ albumId: track.albumId }}
                  className="truncate text-xs text-paper-dim hover:text-brass-300 hover:underline"
                >
                  {track.album}
                </Link>
              </div>
            ) : null}
            <div className={`flex items-center gap-1 ${wrapActions ? 'max-sm:order-last max-sm:basis-full max-sm:justify-end' : ''}`}>
              <TrackLikeButton track={track} />
              <Tooltip label={t('tracks.playNextTitle')}>
                <button
                  type="button"
                  className="icon-btn md-only"
                  aria-label={t('tracks.playNext', { title: track.title })}
                  onClick={() => player.queueTrackNext(meta)}
                >
                  <PlayNextIcon size={20} />
                </button>
              </Tooltip>
              <Tooltip label={t('tracks.addToQueueTitle')}>
                <button
                  type="button"
                  className="icon-btn md-only"
                  aria-label={t('tracks.addToQueue', { title: track.title })}
                  onClick={() => player.queueTrackLast(meta)}
                >
                  <PlusIcon size={20} />
                </button>
              </Tooltip>
              <TrackAddToPlaylistButton track={track} className="md-only" />
              <TrackRowMenu track={track} meta={meta} />
              {rowActions?.(track, position)}
            </div>
            <span className="timecode w-12 text-right">{formatMs(track.durationMs)}</span>
          </div>
        );
      })}
    </div>
  );
}

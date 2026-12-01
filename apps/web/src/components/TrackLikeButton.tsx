import { useTranslation } from 'react-i18next';
import { useLikedTrackIds, useLikeToggle } from '../library/likes';
import type { Track } from '../api/client/types.gen';
import { HeartIcon } from './icons';

// The one like control for a track, shared by track rows, the desktop dock,
// and Now Playing. Every surface reads and writes the same liked cache and
// endpoints, and carries the same accessible name, tooltip and pressed
// state, so the current track shows one consistent heart everywhere.
export function TrackLikeButton({ track, size = 17 }: { track: Track; size?: number }) {
  const { t } = useTranslation();
  const likedIds = useLikedTrackIds();
  const { toggle } = useLikeToggle();
  const liked = likedIds.has(track.id);
  const label = liked ? t('tracks.unlike', { title: track.title }) : t('tracks.like', { title: track.title });
  return (
    <button
      type="button"
      className={`icon-btn track-like shrink-0 ${liked ? 'text-brass-300' : ''}`}
      aria-label={label}
      title={label}
      aria-pressed={liked}
      data-testid="track-like"
      data-liked={liked ? 'true' : 'false'}
      onClick={() => toggle({ trackId: track.id, liked: !liked, track })}
    >
      <HeartIcon size={size} filled={liked} />
    </button>
  );
}

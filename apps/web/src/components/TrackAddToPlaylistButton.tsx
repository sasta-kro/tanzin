import { useTranslation } from 'react-i18next';
import { useAddToPlaylistOpener } from './AddToPlaylistDialog';
import { Tooltip } from './Tooltip';
import { PlaylistPlusIcon } from './icons';
import type { Track } from '../api/client/types.gen';

// The one add-to-playlist action for a track, shared by track rows, the
// song page and Now Playing, mirroring the like control: the same
// accessible name, tooltip and chooser entry everywhere. Opening it never
// touches playback, the queue or the current route.
export function TrackAddToPlaylistButton({ track, size = 20, className = '' }: { track: Track; size?: number; className?: string }) {
  const { t } = useTranslation();
  const openChooser = useAddToPlaylistOpener();
  const label = t('tracks.addToPlaylist', { title: track.title });
  return (
    <Tooltip label={t('tracks.addToPlaylistTitle')}>
      <button
        type="button"
        className={`icon-btn shrink-0 ${className}`}
        aria-label={label}
        data-testid="track-add-to-playlist"
        data-track-id={track.id}
        onClick={() => openChooser(track)}
      >
        <PlaylistPlusIcon size={size} />
      </button>
    </Tooltip>
  );
}

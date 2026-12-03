import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { Album, Artist, PlaylistSummary } from '../api/client/types.gen';
import type { RecentSelection } from '../session/recentSelections';
import { useAlbumPlayback } from '../player/useAlbumPlayback';
import { formatDateTime } from '../lib/format';
import { Artwork } from './Artwork';
import { CloseIcon, PlayIcon, PlaylistIcon } from './icons';

// Album card: the cover navigates, the artist reference is its own sibling
// link, and the play action loads the album detail before starting playback.
export function AlbumCard({ album, onOpen }: { album: Album; onOpen?: (album: Album) => void }) {
  const { t } = useTranslation();
  const { status: playState, play } = useAlbumPlayback(album.id);

  const label =
    playState === 'loading'
      ? t('cards.loadingAlbum', { name: album.name })
      : playState === 'error'
        ? t('cards.retryAlbum', { name: album.name })
        : t('cards.playAlbum', { name: album.name });

  return (
    <div className="cover-card relative" data-testid="album-card" data-album-id={album.id}>
      <div className="album-card-media">
        <Link className="block rounded-[10px]" to="/albums/$albumId" params={{ albumId: album.id }}
          aria-label={t('cards.openAlbum', { name: album.name })}
          onClick={() => onOpen?.(album)}>
          <div className="cover aspect-square">
            <Artwork opaqueId={album.id} alt="" size={300} className="h-full w-full" />
          </div>
        </Link>
        <button
          type="button"
          className="play-fab"
          data-testid="album-card-play"
          aria-label={label}
          disabled={playState === 'loading'}
          onClick={() => void play()}
        >
          <PlayIcon size={20} className={playState === 'loading' ? 'animate-pulse' : undefined} />
        </button>
      </div>
      <Link to="/albums/$albumId" params={{ albumId: album.id }}
        className="mt-2 block truncate text-sm font-semibold text-paper hover:underline" tabIndex={-1}
        onClick={() => onOpen?.(album)}>
        {album.name}
      </Link>
      <p className="truncate text-xs text-paper-dim">
        {album.artistId != null ? (
          <Link to="/artists/$artistId" params={{ artistId: album.artistId }} className="hover:text-brass-300 hover:underline">
            {album.artist}
          </Link>
        ) : (
          album.artist
        )}
        {album.year != null ? <span className="text-paper-faint"> {album.year}</span> : null}
      </p>
      {playState === 'error' ? (
        <p className="mt-1 text-xs text-clay-400" role="status">
          {t('cards.loadError')}
        </p>
      ) : null}
    </div>
  );
}

export function ArtistCard({ artist, albumArtworkId, onOpen }: { artist: Artist; albumArtworkId?: string; onOpen?: (artist: Artist) => void }) {
  const { t } = useTranslation();
  return (
    <Link
      to="/artists/$artistId"
      params={{ artistId: artist.id }}
      className="cover-card block text-center"
      data-testid="artist-card"
      data-artist-id={artist.id}
      onClick={() => onOpen?.(artist)}
    >
      <div className="cover mx-auto aspect-square w-full overflow-hidden rounded-full">
        <Artwork opaqueId={albumArtworkId ?? artist.id} alt={t('artist.portraitOf', { name: artist.name })} size={300} className="h-full w-full" />
      </div>
      <p className="mt-3 truncate text-sm font-semibold text-paper">{artist.name}</p>
      <p className="text-xs text-paper-faint">{t('cards.artist')}</p>
    </Link>
  );
}

// A private playlist tile. The artwork of the first entry lends the tile a
// cover when one exists; playlists without entries carry the note glyph.
export function PlaylistCard({ playlist, artworkId }: { playlist: PlaylistSummary; artworkId?: string }) {
  const { t } = useTranslation();
  return (
    <Link
      to="/playlists/$playlistId"
      params={{ playlistId: playlist.id }}
      className="cover-card block text-center"
      data-testid="playlist-card"
      data-playlist-id={playlist.id}
    >
      <div className="cover aspect-square">
        <Artwork opaqueId={artworkId} alt={t('playlist.artworkAlt', { name: playlist.name })} size={300} className="h-full w-full" />
      </div>
      <p className="mt-3 truncate text-sm font-semibold text-paper">{playlist.name}</p>
      <p className="text-xs text-paper-faint">
        {t('playlist.tracks', { count: playlist.trackCount })}
      </p>
    </Link>
  );
}

// One compact navigable row for a nested playlist: name, track count and
// tags. Shared by the Library hierarchy rows and the playlist detail
// sub-playlist list; only the detail rows carry the playlist glyph. The
// optional context line names the parent chain, which search results use
// to distinguish similarly named lists.
export function PlaylistSummaryRow({
  playlist,
  showIcon = false,
  context,
  onOpen,
}: {
  playlist: PlaylistSummary;
  showIcon?: boolean;
  context?: string;
  onOpen?: (playlist: PlaylistSummary) => void;
}) {
  const { t } = useTranslation();
  const tags = playlist.tags ?? [];
  return (
    <Link
      to="/playlists/$playlistId"
      params={{ playlistId: playlist.id }}
      className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-sm text-paper-dim transition hover:bg-white/5 hover:text-paper"
      onClick={() => onOpen?.(playlist)}
    >
      {showIcon ? <PlaylistIcon size={13} className="self-center text-paper-faint" /> : null}
      <span className="truncate font-medium">{playlist.name}</span>
      {context != null ? <span className="min-w-0 text-xs text-paper-faint [overflow-wrap:anywhere]">{context}</span> : null}
      <span className="text-xs text-paper-faint">{t('playlist.tracks', { count: playlist.trackCount })}</span>
      {tags.length > 0 ? <span className="text-xs text-paper-faint">{tags.join(', ')}</span> : null}
    </Link>
  );
}

// One Library compact-list row: artwork thumbnail beside the name, with the
// track count, last updated stamp and tags as secondary text. It carries
// the same information as the grid tile at list density, so both display
// modes of one section stay comparable. The date line disappears when the
// stamp does not parse rather than rendering an empty separator.
export function PlaylistListRow({
  playlist,
  locale,
  artworkId,
}: {
  playlist: PlaylistSummary;
  locale: string;
  artworkId?: string;
}) {
  const { t } = useTranslation();
  const tags = playlist.tags ?? [];
  const updated = formatDateTime(playlist.updatedAt, locale);
  return (
    <Link
      to="/playlists/$playlistId"
      params={{ playlistId: playlist.id }}
      className="row-hover flex items-center gap-3 rounded-lg px-2 py-2"
      data-testid="playlist-list-row"
      data-playlist-id={playlist.id}
    >
      <span className="cover h-12 w-12 shrink-0 overflow-hidden rounded-md">
        <Artwork opaqueId={artworkId} alt="" size={96} className="h-full w-full" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-paper">{playlist.name}</span>
        <span className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-paper-faint">
          <span>{t('playlist.tracks', { count: playlist.trackCount })}</span>
          {updated.length > 0 ? <span>{t('libraryPage.lastUpdated', { datetime: updated })}</span> : null}
          {tags.length > 0 ? <span className="max-w-full [overflow-wrap:anywhere]">{tags.join(', ')}</span> : null}
        </span>
      </span>
    </Link>
  );
}

// One compact row for a result the listener opened from search: the row
// reopens the destination and the trailing control removes the entry. The
// label snapshot comes from the selection, so the row needs no request.
const SELECTION_KIND_KEYS = {
  track: 'search.selectionTrack',
  album: 'search.selectionAlbum',
  artist: 'search.selectionArtist',
  playlist: 'search.selectionPlaylist',
} as const;

export function RecentSelectionRow({
  selection,
  removeLabel,
  onRemove,
}: {
  selection: RecentSelection;
  removeLabel: string;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const kindLabel = t(SELECTION_KIND_KEYS[selection.kind]);
  const metaParts = [kindLabel];
  if (selection.artist != null && selection.artist.length > 0) metaParts.push(selection.artist);
  if (selection.trackCount != null) metaParts.push(t('playlist.tracks', { count: selection.trackCount }));
  const row = (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium text-paper-dim group-hover:text-paper">{selection.title}</span>
      <span className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-xs text-paper-faint">
        {metaParts.map((part) => (
          <span key={part}>{part}</span>
        ))}
      </span>
    </span>
  );
  const linkClassName =
    'group flex min-w-0 flex-1 items-center rounded-md px-2 py-1.5 text-left transition hover:bg-white/5';
  const destination =
    selection.kind === 'track' ? (
      <Link to="/tracks/$trackId" params={{ trackId: selection.id }} className={linkClassName} data-testid="recent-selection-entry">{row}</Link>
    ) : selection.kind === 'album' ? (
      <Link to="/albums/$albumId" params={{ albumId: selection.id }} className={linkClassName} data-testid="recent-selection-entry">{row}</Link>
    ) : selection.kind === 'artist' ? (
      <Link to="/artists/$artistId" params={{ artistId: selection.id }} className={linkClassName} data-testid="recent-selection-entry">{row}</Link>
    ) : (
      <Link to="/playlists/$playlistId" params={{ playlistId: selection.id }} className={linkClassName} data-testid="recent-selection-entry">{row}</Link>
    );
  return (
    <li className="flex items-center gap-1">
      {destination}
      <button
        type="button"
        className="icon-btn shrink-0"
        aria-label={removeLabel}
        data-testid="recent-selection-remove"
        onClick={onRemove}
      >
        <CloseIcon size={14} />
      </button>
    </li>
  );
}

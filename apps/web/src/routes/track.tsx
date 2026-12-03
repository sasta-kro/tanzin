import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  albumDetailQuery,
  albumListQuery,
  artistDetailQuery,
  trackDetailQuery,
  trackLyricsQuery,
} from '../api/queries';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { currentEntry, trackFromApi } from '../player/queue';
import type { Track } from '../api/client/types.gen';
import { formatMs } from '../lib/format';
import { Artwork } from '../components/Artwork';
import { AlbumCard } from '../components/cards';
import { NextTrackButton, PreviousTrackButton, SeekBar } from '../components/controls';
import { Tooltip } from '../components/Tooltip';
import { TrackList } from '../components/TrackList';
import { TrackLikeButton } from '../components/TrackLikeButton';
import { TrackAddToPlaylistButton } from '../components/TrackAddToPlaylistButton';
import { ErrorState, SectionHeader, SkeletonGrid, SkeletonRows } from '../components/states';
import { PauseIcon, PlayIcon, PlayNextIcon, PlusIcon } from '../components/icons';

// Bounded related content: the source album and the artist feed context and
// track lists, at most two further albums by the artist add depth, and the
// shared catalog list only fills the suggestion row from its cache-friendly
// alphabetical query. Every query reuses the shared cache keys.
const EXTRA_ARTIST_ALBUMS = 2;
const MORE_TRACKS_LIMIT = 8;
const MORE_RELEASES_LIMIT = 10;
const CATALOG_PICKS_LIMIT = 6;

// Lyrics render as static selectable text; long lyrics open from a preview.
const LYRICS_PREVIEW_LINES = 8;

function useIsTrackCurrent(trackId: string): { isCurrent: boolean; playing: boolean } {
  const queue = playerStore((state) => state.queue);
  const status = playerStore((state) => state.status);
  const entry = currentEntry(queue);
  const isCurrent = entry?.track.id === trackId;
  const playing = status === 'playing' || status === 'loading' || status === 'buffering';
  return { isCurrent, playing };
}

// One play control for the hero and the condensed bar. A track that is
// current toggles playback; any other track starts from its album context
// when the source album is loaded, so the queue keeps its natural order.
function TrackPlayControl({
  track,
  albumTracks,
  variant = 'label',
  testid,
}: {
  track: Track;
  albumTracks: Track[] | undefined;
  variant?: 'label' | 'icon';
  testid: string;
}) {
  const { t } = useTranslation();
  const { isCurrent, playing } = useIsTrackCurrent(track.id);
  const audioElsewhere = playerStore(
    (state) => state.link.mode === 'linked' && state.link.remoteAudio,
  );
  const showsPause = isCurrent && playing && !audioElsewhere;

  const start = () => {
    const albumIndex = albumTracks?.findIndex((entry) => entry.id === track.id) ?? -1;
    if (albumTracks != null && albumIndex >= 0) {
      player.playTrackList(albumTracks.map(trackFromApi), albumIndex);
      return;
    }
    player.playTrackList([trackFromApi(track)], 0);
  };

  const label = showsPause
    ? t('controls.pause')
    : isCurrent && playing
      ? t('tabPlayback.playHere')
      : isCurrent
        ? t('track.resume')
        : t('common.play');

  return (
    <button
      type="button"
      data-testid={testid}
      aria-label={variant === 'icon' ? label : undefined}
      onClick={() => (isCurrent ? player.togglePlayPause() : start())}
      className={variant === 'icon' ? 'icon-btn' : 'btn btn-brass'}
    >
      {showsPause ? <PauseIcon size={variant === 'icon' ? 20 : 16} /> : <PlayIcon size={variant === 'icon' ? 20 : 16} />}
      {variant === 'icon' ? null : label}
    </button>
  );
}

function StaticLyrics({ trackId }: { trackId: string }) {
  const { t } = useTranslation();
  const lyrics = useQuery(trackLyricsQuery(trackId));
  const [expanded, setExpanded] = useState(false);

  if (lyrics.isPending) {
    return (
      <div className="space-y-3" role="status" data-testid="lyrics-loading" aria-busy="true">
        <span className="sr-only">{t('lyrics.loading')}</span>
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="skeleton h-4" style={{ width: `${58 + ((index * 13) % 36)}%` }} />
        ))}
      </div>
    );
  }

  if (lyrics.isError) {
    return (
      <div className="flex flex-wrap items-center gap-3 py-2" role="status" data-testid="lyrics-unavailable">
        <p className="min-w-0 flex-1 text-sm text-paper-dim">{t('lyrics.unavailable')}</p>
        <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={() => void lyrics.refetch()}>
          {t('common.retry')}
        </button>
      </div>
    );
  }

  const lines = lyrics.data?.lines ?? [];
  if (lines.length === 0) {
    return (
      <p className="py-2 text-sm text-paper-dim" data-testid="lyrics-empty">
        {t('lyrics.empty')}
      </p>
    );
  }

  // Timing stays on the playback surfaces; here every line is plain
  // selectable text, with blank lines kept so the writer's spacing survives.
  const visible = expanded ? lines : lines.slice(0, LYRICS_PREVIEW_LINES);
  return (
    <div>
      <div className="space-y-1.5" data-testid="track-lyrics">
        {visible.map((line, index) => (
          <p key={index} className="text-[0.9375rem] leading-relaxed text-paper-dim" data-testid="track-lyrics-line">
            {line.text.length > 0 ? line.text : ' '}
          </p>
        ))}
      </div>
      {lines.length > LYRICS_PREVIEW_LINES ? (
        <button
          type="button"
          className="btn btn-ghost mt-3 px-3 py-1 text-xs"
          data-testid={expanded ? 'track-lyrics-collapse' : 'track-lyrics-expand'}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('track.showFewerLyrics') : t('track.showAllLyrics')}
        </button>
      ) : null}
    </div>
  );
}

export function TrackPage({ trackId }: { trackId: string }) {
  const { t } = useTranslation();
  const track = useQuery(trackDetailQuery(trackId));
  // The hero playback surface exists only while this page's song is the one
  // the queue is playing: a different song page never steers or seeks the
  // playing track, and starting the page's song brings the controls up.
  const { isCurrent } = useIsTrackCurrent(track.data?.id ?? '');

  const albumId = track.data?.albumId ?? null;
  const artistId = track.data?.artistId ?? null;
  const album = useQuery({ ...albumDetailQuery(albumId ?? ''), enabled: albumId != null });
  const artist = useQuery({ ...artistDetailQuery(artistId ?? ''), enabled: artistId != null });
  const catalog = useQuery({ ...albumListQuery('alphabetical'), enabled: track.data != null });

  // A missing album or artist leaves the song itself usable: related
  // sections simply stay away when their data did not arrive.
  const albumTracks = album.data?.tracks;
  const artistAlbums = artist.data?.albums ?? [];
  const otherArtistAlbums = artistAlbums.filter((entry) => entry.id !== albumId);
  const extraAlbumIds = otherArtistAlbums.slice(0, EXTRA_ARTIST_ALBUMS).map((entry) => entry.id);
  const extraAlbumOne = useQuery({ ...albumDetailQuery(extraAlbumIds[0] ?? ''), enabled: extraAlbumIds[0] != null });
  const extraAlbumTwo = useQuery({ ...albumDetailQuery(extraAlbumIds[1] ?? ''), enabled: extraAlbumIds[1] != null });

  // The condensed bar keeps the title and play action reachable while a
  // long page scrolls. Observe once the fetched song has mounted its hero.
  const heroRef = useRef<HTMLElement | null>(null);
  const hasHero = track.data != null && !track.isError;
  const [condensed, setCondensed] = useState(false);
  useEffect(() => {
    const hero = heroRef.current;
    if (!hasHero || hero == null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => setCondensed(!entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0)),
      { root: hero.closest('main') },
    );
    observer.observe(hero);
    return () => observer.disconnect();
  }, [hasHero]);

  if (track.isPending) {
    return (
      <div className="space-y-8">
        <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
          <div className="skeleton h-44 w-44 rounded-[10px] sm:h-52 sm:w-52" />
          <div className="space-y-3">
            <div className="skeleton h-10 w-64" />
            <div className="skeleton h-4 w-44" />
          </div>
        </div>
        <SkeletonRows count={4} />
        <SkeletonGrid count={5} />
      </div>
    );
  }
  if (track.isError || track.data == null) {
    return (
      <ErrorState
        message={track.error?.message ?? t('track.unavailable')}
        onRetry={() => void track.refetch()}
      />
    );
  }

  const detail = track.data;

  const moreTracks: Track[] = [];
  const seenTrackIds = new Set<string>([detail.id]);
  const candidateTracks: Track[] = [
    ...(albumTracks ?? []).filter((entry) => entry.artistId === artistId),
    ...(extraAlbumOne.data?.tracks ?? []),
    ...(extraAlbumTwo.data?.tracks ?? []),
  ];
  for (const candidate of candidateTracks) {
    if (seenTrackIds.has(candidate.id)) continue;
    if (artistId != null && candidate.artistId !== artistId) continue;
    seenTrackIds.add(candidate.id);
    moreTracks.push(candidate);
    if (moreTracks.length >= MORE_TRACKS_LIMIT) break;
  }

  const otherReleases = otherArtistAlbums.slice(0, MORE_RELEASES_LIMIT);
  const relatedAlbumIds = new Set<string>([...(albumId != null ? [albumId] : []), ...artistAlbums.map((entry) => entry.id)]);
  const catalogPicks = (catalog.data ?? [])
    .filter((entry) => !relatedAlbumIds.has(entry.id))
    .slice(0, CATALOG_PICKS_LIMIT);

  const information: Array<{ label: string; value: string }> = [];
  if (detail.artist != null) information.push({ label: t('track.artistLabel'), value: detail.artist });
  if (detail.album != null) information.push({ label: t('track.albumLabel'), value: detail.album });
  information.push({ label: t('track.durationLabel'), value: formatMs(detail.durationMs) });
  if (detail.year != null) information.push({ label: t('track.yearLabel'), value: String(detail.year) });
  if (detail.trackNumber != null) information.push({ label: t('track.trackNumberLabel'), value: String(detail.trackNumber) });
  if (detail.discNumber != null) information.push({ label: t('track.discNumberLabel'), value: String(detail.discNumber) });

  const artistSectionTitle = t('track.moreByArtist', { artist: detail.artist });

  return (
    <div className="space-y-10">
      <div className="sticky top-0 z-30 !mb-0 h-0" data-testid="track-sticky-bar" data-visible={condensed ? 'true' : 'false'}>
        {condensed ? (
          <div className="track-condensed-bar">
            <div className="cover h-10 w-10 shrink-0">
              <Artwork opaqueId={detail.albumId ?? detail.id} alt="" size={96} className="h-full w-full" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-paper">{detail.title}</p>
              <p className="truncate text-xs text-paper-dim">{detail.artist}</p>
            </div>
            <TrackLikeButton track={detail} size={18} />
            <TrackPlayControl track={detail} albumTracks={albumTracks} variant="icon" testid="play-track-sticky" />
          </div>
        ) : null}
      </div>

      <header ref={heroRef} className="track-hero flex flex-col items-center gap-6 sm:flex-row sm:items-end" data-testid="track-hero">
        <div className="cover h-44 w-44 shrink-0 sm:h-52 sm:w-52" data-testid="track-hero-artwork">
          <Artwork
            opaqueId={detail.albumId ?? detail.id}
            alt={t('track.artworkFor', { title: detail.title })}
            size={600}
            className="h-full w-full"
          />
        </div>
        <div className="min-w-0 text-center sm:text-left">
          <h1 className="display mt-1 break-words text-3xl text-paper sm:text-5xl" data-testid="track-title">
            {detail.title}
          </h1>
          <p className="mt-2 flex flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5 text-sm text-paper-dim sm:justify-start">
            {detail.artistId != null ? (
              <Link
                to="/artists/$artistId"
                params={{ artistId: detail.artistId }}
                className="font-semibold text-brass-300 hover:underline"
              >
                {detail.artist}
              </Link>
            ) : (
              <span className="font-semibold text-paper">{detail.artist}</span>
            )}
            {detail.albumId != null ? (
              <Link
                to="/albums/$albumId"
                params={{ albumId: detail.albumId }}
                className="hover:text-brass-300 hover:underline"
              >
                {detail.album}
              </Link>
            ) : null}
            {detail.year != null ? <span>{detail.year}</span> : null}
            <span>{formatMs(detail.durationMs)}</span>
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3 sm:justify-start">
            {isCurrent ? (
              <PreviousTrackButton className="icon-btn transport md-hide" testid="track-hero-previous" />
            ) : null}
            <TrackPlayControl track={detail} albumTracks={albumTracks} testid="play-track" />
            {isCurrent ? <NextTrackButton className="icon-btn transport md-hide" testid="track-hero-next" /> : null}
            <TrackLikeButton track={detail} size={20} />
            <Tooltip label={t('tracks.playNextTitle')}>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('tracks.playNext', { title: detail.title })}
                onClick={() => player.queueTrackNext(trackFromApi(detail))}
              >
                <PlayNextIcon size={20} />
              </button>
            </Tooltip>
            <Tooltip label={t('tracks.addToQueueTitle')}>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('tracks.addToQueue', { title: detail.title })}
                onClick={() => player.queueTrackLast(trackFromApi(detail))}
              >
                <PlusIcon size={20} />
              </button>
            </Tooltip>
            <TrackAddToPlaylistButton track={detail} />
          </div>
          {/* The current-track scrubber rides under the hero actions below
            * the desktop dock breakpoint; the dock owns seeking from there
            * up. It carries no play control, so the pill stays the one hero
            * play button on every width. */}
          {isCurrent ? (
            <div className="mt-4 md:hidden" data-testid="track-hero-seek-surface">
              <SeekBar testid="track-hero-seek" touch />
            </div>
          ) : null}
        </div>
      </header>

      <section aria-label={t('lyrics.title')} data-testid="track-lyrics-section">
        <SectionHeader title={t('lyrics.title')} />
        <div className="panel px-4 py-3 sm:px-5">
          <StaticLyrics trackId={detail.id} />
        </div>
      </section>

      {detail.artistId != null && artist.data != null ? (
        <section aria-label={artistSectionTitle} data-testid="track-artist-section">
          <SectionHeader
            title={artistSectionTitle}
            action={
              <Link to="/artists/$artistId" params={{ artistId: detail.artistId }} className="section-link">
                {t('track.viewArtist')}
              </Link>
            }
          />
          <div className="mb-4 flex items-center gap-4" data-testid="track-artist-context">
            <div className="cover h-14 w-14 shrink-0 overflow-hidden rounded-full">
              <Artwork
                opaqueId={artistAlbums[0]?.id ?? artist.data.id}
                alt={t('artist.portraitOf', { name: artist.data.name })}
                size={300}
                className="h-full w-full"
              />
            </div>
            <div className="min-w-0">
              <p className="truncate font-semibold text-paper">{artist.data.name}</p>
              <p className="text-xs text-paper-faint">
                {t('artist.albumsInCatalog', { count: artistAlbums.length })}
              </p>
            </div>
          </div>
          {moreTracks.length > 0 ? (
            <TrackList tracks={moreTracks} context={{ label: artistSectionTitle }} showAlbumColumn showIndex={false} />
          ) : (
            <p className="text-sm text-paper-faint">{t('track.noOtherTracks', { artist: artist.data.name })}</p>
          )}
        </section>
      ) : null}

      {otherReleases.length > 0 ? (
        <section aria-label={t('track.moreReleases', { artist: detail.artist })} data-testid="track-releases-section">
          <SectionHeader title={t('track.moreReleases', { artist: detail.artist })} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {otherReleases.map((release) => (
              <AlbumCard key={release.id} album={release} />
            ))}
          </div>
        </section>
      ) : null}

      {catalogPicks.length > 0 ? (
        <section aria-label={t('home.fromTheCatalog')} data-testid="track-catalog-section">
          <SectionHeader title={t('home.fromTheCatalog')} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {catalogPicks.map((pick) => (
              <AlbumCard key={pick.id} album={pick} />
            ))}
          </div>
        </section>
      ) : null}

      {album.data != null && (albumTracks?.length ?? 0) > 0 ? (
        <section
          aria-label={t('track.fromAlbumSection', { name: album.data.name })}
          data-testid="track-album-section"
        >
          <SectionHeader
            title={t('track.fromAlbumSection', { name: album.data.name })}
            action={
              <Link to="/albums/$albumId" params={{ albumId: album.data.id }} className="section-link">
                {t('queue.viewAlbum')}
              </Link>
            }
          />
          <TrackList tracks={albumTracks ?? []} context={{ label: album.data.name }} />
        </section>
      ) : null}

      <section aria-label={t('track.information')} data-testid="track-information-section">
        <SectionHeader title={t('track.information')} />
        <dl className="panel grid gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-2 sm:px-5" data-testid="track-information">
          {information.map(({ label, value }) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs font-semibold text-paper-faint">{label}</dt>
              <dd className="truncate text-sm text-paper">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import {
  filterPlaylistsByTag,
  getAlbum,
  getArtist,
  getMe,
  getPlaylist,
  getTrack,
  getTrackLyrics,
  getTrackMediaInfo,
  listAlbums,
  listArtists,
  listLikedTracks,
  listMyHistory,
  listPlaylists,
  search,
} from './index';
import type { QualityMode } from '../player/quality';
import i18n from '../i18n';

// Problem Details prose can change independently of the interface locale.
export function apiErrorMessage(error: unknown, forbiddenKey = 'errors.forbidden'): string {
  if (error != null && typeof error === 'object' && 'status' in error) {
    switch (error.status) {
      case 400: return i18n.t('errors.invalidRequest');
      case 401: return i18n.t('errors.signInRequired');
      case 403: return i18n.t(forbiddenKey);
      case 404: return i18n.t('errors.notFound');
      case 409: return i18n.t('errors.conflict');
      case 429: return i18n.t('errors.rateLimited');
    }
  }
  return i18n.t('errors.requestFailed');
}

export const meQuery = () =>
  queryOptions({
    queryKey: ['me'],
    queryFn: async ({ signal }) => {
      const { data, error, response } = await getMe({ signal });
      // An absent session is a normal state for the sign-in flow, not an
      // error; anything else surfaces as a query failure.
      if (response?.status === 401) return null;
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

// Library pages fetch bounded pages instead of claiming the whole catalog.
// The fixture catalog currently fits one page, so the continuation path is
// additionally pinned by the API integration suite.
export const LIBRARY_PAGE_SIZE = 12;

export const artistPagesQuery = () =>
  infiniteQueryOptions({
    queryKey: ['catalog', 'artists', 'paged'],
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await listArtists({ query: { limit: LIBRARY_PAGE_SIZE, offset: pageParam }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.artists ?? [];
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < LIBRARY_PAGE_SIZE ? undefined : allPages.length * LIBRARY_PAGE_SIZE,
    staleTime: 5 * 60 * 1000,
  });

export const albumPagesQuery = (sort: 'alphabetical' | 'newest') =>
  infiniteQueryOptions({
    queryKey: ['catalog', 'albums', 'paged', sort],
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await listAlbums({ query: { sort, limit: LIBRARY_PAGE_SIZE, offset: pageParam }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.albums ?? [];
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < LIBRARY_PAGE_SIZE ? undefined : allPages.length * LIBRARY_PAGE_SIZE,
    staleTime: 5 * 60 * 1000,
  });

export const artistListQuery = () =>
  queryOptions({
    queryKey: ['catalog', 'artists'],
    queryFn: async ({ signal }) => {
      const { data, error } = await listArtists({ signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.artists ?? [];
    },
    staleTime: 5 * 60 * 1000,
  });

export const albumListQuery = (sort: 'alphabetical' | 'newest') =>
  queryOptions({
    queryKey: ['catalog', 'albums', sort],
    queryFn: async ({ signal }) => {
      const { data, error } = await listAlbums({ query: { sort }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.albums ?? [];
    },
    staleTime: 5 * 60 * 1000,
  });

export const artistDetailQuery = (artistId: string) =>
  queryOptions({
    queryKey: ['catalog', 'artist', artistId],
    queryFn: async ({ signal }) => {
      const { data, error } = await getArtist({ path: { id: artistId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 5 * 60 * 1000,
  });

export const albumDetailQuery = (albumId: string) =>
  queryOptions({
    queryKey: ['catalog', 'album', albumId],
    queryFn: async ({ signal }) => {
      const { data, error } = await getAlbum({ path: { id: albumId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 5 * 60 * 1000,
  });

export const trackDetailQuery = (trackId: string) =>
  queryOptions({
    queryKey: ['catalog', 'track', trackId],
    queryFn: async ({ signal }) => {
      const { data, error } = await getTrack({ path: { id: trackId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 5 * 60 * 1000,
  });

export const searchQuery = (query: string) =>
  queryOptions({
    queryKey: ['search', query],
    queryFn: async ({ signal }) => {
      const { data, error } = await search({ query: { q: query, limit: 20 }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 30 * 1000,
    enabled: query.trim().length > 0,
  });

// Personal library state lives under the 'library' key namespace so an
// account switch can drop it together with the catalog views.
export const playlistListQuery = () =>
  queryOptions({
    queryKey: ['library', 'playlists'],
    queryFn: async ({ signal }) => {
      const { data, error } = await listPlaylists({ signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.playlists ?? [];
    },
    staleTime: 30 * 1000,
  });

// Shared key prefixes so playlist writes can invalidate every detail or
// filter result through one narrow root instead of the whole library scope.
export const playlistDetailRootKey = ['library', 'playlist'] as const;

export const playlistDetailQuery = (playlistId: string) =>
  queryOptions({
    queryKey: [...playlistDetailRootKey, playlistId],
    queryFn: async ({ signal }) => {
      const { data, error } = await getPlaylist({ path: { id: playlistId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 15 * 1000,
  });

// The combined selection resolves on the server so playback sees the same
// walk-order deduplication and bound the API reports. The selection is part
// of the key so each chosen label set caches its own result.
export const playlistTagFilterRootKey = ['library', 'playlist-tag-filter'] as const;

export const playlistTagFilterQuery = (tags: string[], match: 'any' | 'all') =>
  queryOptions({
    queryKey: [...playlistTagFilterRootKey, match, ...tags],
    queryFn: async ({ signal }) => {
      const { data, error } = await filterPlaylistsByTag({ body: { tags, match }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 15 * 1000,
    enabled: tags.length > 0,
  });

export const likedTracksQuery = () =>
  queryOptions({
    queryKey: ['library', 'likes'],
    queryFn: async ({ signal }) => {
      const { data, error } = await listLikedTracks({ signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.tracks ?? [];
    },
    staleTime: 30 * 1000,
  });

export const HISTORY_PAGE_SIZE = 50;

export const historyPagesQuery = () =>
  infiniteQueryOptions({
    queryKey: ['library', 'history', 'paged'],
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await listMyHistory({ query: { limit: HISTORY_PAGE_SIZE, offset: pageParam }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.events ?? [];
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < HISTORY_PAGE_SIZE ? undefined : allPages.length * HISTORY_PAGE_SIZE,
    staleTime: 10 * 1000,
  });

// Media URLs are session-cookie authorized; the audio element and <img>
// elements simply point at them. The quality mode and the capability hint
// travel on every media request; neither can override the authorized track.
export function trackMediaUrl(trackId: string, quality: QualityMode, accept: string): string {
  const params = new URLSearchParams({ quality });
  if (accept.length > 0) {
    params.set('accept', accept);
  }
  return `/api/v1/media/tracks/${encodeURIComponent(trackId)}?${params.toString()}`;
}

export function artworkUrl(opaqueId: string | undefined, size: number): string | null {
  if (opaqueId == null) return null;
  return `/api/v1/media/artwork/${encodeURIComponent(opaqueId)}?size=${size}`;
}

// The delivery decision describes how a track streams in a quality mode for
// this browser: direct source bytes or an on-demand conversion, plus the
// current conversion capacity. It never starts a conversion itself. Callers
// that need fresh capacity (the busy check after a stream failure) override
// staleness locally.
export const trackDeliveryQuery = (trackId: string, quality: QualityMode, accept: string) =>
  queryOptions({
    queryKey: ['media', 'delivery', trackId, quality, accept],
    queryFn: async ({ signal }) => {
      const { data, error } = await getTrackMediaInfo({
        path: { id: trackId },
        query: { quality, ...(accept.length > 0 ? { accept } : {}) },
        signal,
      });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 10 * 1000,
  });

// Lyric content is untrusted text rendered as plain text. A track without
// lyrics resolves to an empty line list, so the absence of lyrics stays a
// normal answered state rather than an error.
export const trackLyricsQuery = (trackId: string) =>
  queryOptions({
    queryKey: ['lyrics', trackId],
    queryFn: async ({ signal }) => {
      const { data, error } = await getTrackLyrics({ path: { id: trackId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    staleTime: 5 * 60 * 1000,
  });

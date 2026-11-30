import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import { getAlbum, getArtist, getMe, getTrack, listAlbums, listArtists, search, type Problem } from './index';

// Reads a human-facing message from a Problem response without leaking any
// internal detail beyond what the contract already exposes.
export function apiErrorMessage(error: unknown): string {
  if (error != null && typeof error === 'object' && 'detail' in error) {
    const problem = error as Problem;
    if (typeof problem.detail === 'string' && problem.detail.length > 0) {
      return problem.detail;
    }
  }
  return 'The request failed. Check the connection and try again.';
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

// Media URLs are session-cookie authorized; the audio element and <img>
// elements simply point at them.
export function trackMediaUrl(trackId: string): string {
  return `/api/v1/media/tracks/${encodeURIComponent(trackId)}`;
}

export function artworkUrl(opaqueId: string | undefined, size: number): string | null {
  if (opaqueId == null) return null;
  return `/api/v1/media/artwork/${encodeURIComponent(opaqueId)}?size=${size}`;
}

// API access: same-origin generated client plus a shared unauthorized hook.
// The session cookie rides on same-origin requests, so no token handling
// happens anywhere in the client.

import { client } from './client/client.gen';
import {
  filterPlaylistsByTag as filterPlaylistsByTagSdk,
  getAlbum as getAlbumSdk,
  getArtist as getArtistSdk,
  getMe as getMeSdk,
  getPlaylist as getPlaylistSdk,
  getTrack as getTrackSdk,
  listAlbums as listAlbumsSdk,
  listArtists as listArtistsSdk,
  listLikedTracks as listLikedTracksSdk,
  listMyHistory as listMyHistorySdk,
  listPlaylists as listPlaylistsSdk,
  search as searchSdk,
  updatePlaylistOrganization as updatePlaylistOrganizationSdk,
  type FilterPlaylistsByTagData,
  type GetAlbumData,
  type GetArtistData,
  type GetMeData,
  type GetPlaylistData,
  type GetTrackData,
  type ListAlbumsData,
  type ListArtistsData,
  type ListLikedTracksData,
  type ListMyHistoryData,
  type ListPlaylistsData,
  type Options,
  type SearchData,
  type UpdatePlaylistOrganizationData,
} from './client';

// The app is always served from the API origin; relative URLs keep the
// binding independent of host or port.
client.setConfig({ baseUrl: '' });

export interface UnauthorizedInfo {
  status: number;
  url: string;
}

type UnauthorizedListener = (info: UnauthorizedInfo) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

// Responses that authenticate or redeem by design return 401 for wrong
// credentials; those are form errors, never session-loss signals. The same
// applies to the identity endpoint itself, whose query handles its own 401.
export function isCredentialCheckResponse(info: { status: number; url?: string }): boolean {
  const path = (info.url ?? '').split(/[?#]/, 1)[0];
  return (
    path.endsWith('/api/v1/auth/login') ||
    path.endsWith('/api/v1/invitations/redeem') ||
    path.endsWith('/api/v1/me')
  );
}

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

client.interceptors.response.use((response) => {
  const info = { status: response.status, url: response.url };
  if (response.status === 401 && !isCredentialCheckResponse(info)) {
    unauthorizedListeners.forEach((listener) => listener(info));
  }
  return response;
});

// Account-scoped reads run under TanStack Query's cancellation signals. The
// generated request options do not declare signal even though the client
// spreads it into the fetch request init, so these wrappers carry the type
// in one place instead of casting at every call site.
type WithSignal<T> = T & { signal?: AbortSignal };

export function getMe(options?: WithSignal<Options<GetMeData, false>>) {
  return getMeSdk<false>(options as Options<GetMeData, false>);
}

export function listArtists(options?: WithSignal<Options<ListArtistsData, false>>) {
  return listArtistsSdk<false>(options as Options<ListArtistsData, false>);
}

export function listAlbums(options: WithSignal<Options<ListAlbumsData, false>>) {
  return listAlbumsSdk<false>(options as Options<ListAlbumsData, false>);
}

export function getArtist(options: WithSignal<Options<GetArtistData, false>>) {
  return getArtistSdk<false>(options as Options<GetArtistData, false>);
}

export function getAlbum(options: WithSignal<Options<GetAlbumData, false>>) {
  return getAlbumSdk<false>(options as Options<GetAlbumData, false>);
}

export function getTrack(options: WithSignal<Options<GetTrackData, false>>) {
  return getTrackSdk<false>(options as Options<GetTrackData, false>);
}

export function search(options: WithSignal<Options<SearchData, false>>) {
  return searchSdk<false>(options as Options<SearchData, false>);
}

export function listPlaylists(options?: WithSignal<Options<ListPlaylistsData, false>>) {
  return listPlaylistsSdk<false>(options as Options<ListPlaylistsData, false>);
}

export function getPlaylist(options: WithSignal<Options<GetPlaylistData, false>>) {
  return getPlaylistSdk<false>(options as Options<GetPlaylistData, false>);
}

export function listLikedTracks(options?: WithSignal<Options<ListLikedTracksData, false>>) {
  return listLikedTracksSdk<false>(options as Options<ListLikedTracksData, false>);
}

export function listMyHistory(options?: WithSignal<Options<ListMyHistoryData, false>>) {
  return listMyHistorySdk<false>(options as Options<ListMyHistoryData, false>);
}

// The parent assignment and tag list travel together: omitting parent
// places the playlist at the Library root.
export function updatePlaylistOrganization(options: WithSignal<Options<UpdatePlaylistOrganizationData, false>>) {
  return updatePlaylistOrganizationSdk<false>(options as Options<UpdatePlaylistOrganizationData, false>);
}

export function filterPlaylistsByTag(options: WithSignal<Options<FilterPlaylistsByTagData, false>>) {
  return filterPlaylistsByTagSdk<false>(options as Options<FilterPlaylistsByTagData, false>);
}

export * from './client';

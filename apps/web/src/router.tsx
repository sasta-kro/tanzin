import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from '@tanstack/react-router';
import type { QueryClient } from '@tanstack/react-query';
import { meQuery } from './api/queries';
// Initializes the shared i18n instance before any route component renders.
// main.tsx stays untouched; importing from the router covers every surface.
import './i18n';
import { queryClient } from './queryClient';
import { AppShell } from './shell/AppShell';
import { LoginPage } from './routes/login';
import { RedeemPage } from './routes/redeem';
import { HomePage } from './routes/home';
import { LibraryPage } from './routes/library';
import { LikedPage } from './routes/liked';
import { HistoryPage } from './routes/history';
import { PlaylistPage } from './routes/playlist';
import { AdminPage } from './routes/admin';
import { SearchPage, isSearchTypeFilter, type SearchTypeFilter } from './routes/search';
import { ArtistPage } from './routes/artist';
import { AlbumPage } from './routes/album';
import { TrackPage } from './routes/track';
import { NowPlayingPage } from './routes/queue';
import { SettingsPage } from './routes/settings';

interface RouterContext {
  queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: () => <Outlet />,
});

const loginSearch = (search: Record<string, unknown>): { reason?: string } => ({
  reason: typeof search.reason === 'string' ? search.reason : undefined,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: loginSearch,
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(meQuery());
    if (user != null) {
      throw redirect({ to: '/' });
    }
  },
  component: function LoginEntry() {
    const { reason } = loginRoute.useSearch();
    return <LoginPage reason={reason} />;
  },
});

// The invitation token never arrives through the URL: the redeem form takes
// a pasted token so links and referrers stay free of usable credentials.
const redeemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/redeem',
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(meQuery());
    if (user != null) {
      throw redirect({ to: '/' });
    }
  },
  component: RedeemPage,
});

const protectedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'protected',
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(meQuery());
    if (user == null) {
      throw redirect({ to: '/login', search: { reason: 'required' } });
    }
  },
  // The shell reads the identity itself; the guard above guarantees it.
  component: AppShell,
});

const homeRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/',
  component: HomePage,
});

const libraryRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/library',
  component: LibraryPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/settings',
  component: SettingsPage,
});

const likedRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/liked',
  component: LikedPage,
});

const historyRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/history',
  component: HistoryPage,
});

const playlistRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/playlists/$playlistId',
  component: function PlaylistEntry() {
    const { playlistId } = playlistRoute.useParams();
    // Keying by the route parameter resets every page draft (the rename
    // field, the organization editor, open panels and failure banners) when
    // the same route navigates to a different playlist.
    return <PlaylistPage key={playlistId} playlistId={playlistId} />;
  },
});

const adminRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/admin',
  component: AdminPage,
});

const searchSearch = (search: Record<string, unknown>): { q?: string; type?: SearchTypeFilter } => ({
  q: typeof search.q === 'string' ? search.q : undefined,
  type: isSearchTypeFilter(search.type) ? search.type : undefined,
});

const searchRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/search',
  validateSearch: searchSearch,
  component: function SearchEntry() {
    const { q, type } = searchRoute.useSearch();
    return <SearchPage initialQuery={q ?? ''} initialType={type ?? null} />;
  },
});

const artistRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/artists/$artistId',
  component: function ArtistEntry() {
    const { artistId } = artistRoute.useParams();
    return <ArtistPage artistId={artistId} />;
  },
});

const albumRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/albums/$albumId',
  component: function AlbumEntry() {
    const { albumId } = albumRoute.useParams();
    return <AlbumPage albumId={albumId} />;
  },
});

const queueRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/queue',
  component: NowPlayingPage,
});

const trackRoute = createRoute({
  getParentRoute: () => protectedRoute,
  path: '/tracks/$trackId',
  component: function TrackEntry() {
    const { trackId } = trackRoute.useParams();
    // Keying by the route parameter resets the lyrics expansion and the
    // condensed bar when the same route navigates to a different song.
    return <TrackPage key={trackId} trackId={trackId} />;
  },
});

// Each addChildren call returns the parent with its children registered in
// the types the router depends on; the bare routes lose that registration.
const protectedTree = protectedRoute.addChildren([
  homeRoute,
  libraryRoute,
  likedRoute,
  historyRoute,
  playlistRoute,
  adminRoute,
  searchRoute,
  artistRoute,
  albumRoute,
  queueRoute,
  trackRoute,
  settingsRoute,
]);
const routeTree = rootRoute.addChildren([loginRoute, redeemRoute, protectedTree]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
});

// Route types register through router-core, which owns the Register
// interface in this router version.
declare module '@tanstack/router-core' {
  interface Register {
    router: typeof router;
  }
}

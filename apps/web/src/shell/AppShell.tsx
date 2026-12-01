import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { Link, Outlet, useCanGoBack, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { meQuery, playlistListQuery } from '../api/queries';
import { consumeIntentionalSignOut, useSignOut } from '../session/session';
import {
  BrandGlyph,
  ChevronsLeftIcon,
  ChevronsRightIcon,
  HeartIcon,
  HistoryIcon,
  LibraryIcon,
  LogoutIcon,
  QueueIcon,
  SearchIcon,
  ShieldIcon,
} from '../components/icons';
import { PlayerBar } from '../components/PlayerBar';
import { Tooltip } from '../components/Tooltip';
import { TabPlaybackDialog } from '../components/TabPlaybackDialog';
import { LyricsPane } from '../components/LyricsPane';
import { PaneDivider } from '../components/PaneDivider';
import { AppearanceToggle } from '../appearance/AppearanceControls';
import { useMediaQuery, useViewportWidth } from '../lib/useMediaQuery';
import {
  NAV_DEFAULT_WIDTH,
  LYRICS_DEFAULT_WIDTH,
  LYRICS_MIN_WIDTH,
  NAV_MAX_WIDTH,
  NAV_MIN_WIDTH,
  clampLyricsWidth,
  clampNavWidth,
  loadLayoutPrefs,
  saveLayoutPrefs,
  NAV_RAIL_WIDTH,
  type LayoutPrefs,
} from './layoutPrefs';
import { BackIcon, HomeIcon, SettingsIcon } from './icons';
import type { User } from '../api/client/types.gen';

// The browsing lyrics pane needs room for the content area beside it; below
// this width the dock hands lyrics off to the inline Now Playing view.
const LYRICS_PANE_QUERY = '(min-width: 64rem)';
const CONTENT_MIN_WIDTH = 400;

// Global space toggles playback when focus rests on the browsing surface,
// never while typing or on interactive controls that own the key.
function useGlobalPlaybackKeys() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName ?? '';
      const interactive = ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tagName);
      if (interactive || target?.isContentEditable || target?.closest('.lyrics-scroll')) return;
      event.preventDefault();
      player.togglePlayPause();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

function useNavItems() {
  const { t } = useTranslation();
  return [
    { to: '/', label: t('nav.home'), icon: <HomeIcon />, testid: 'nav-home' },
    { to: '/search', label: t('nav.search'), icon: <SearchIcon size={20} />, testid: 'nav-search' },
    { to: '/library', label: t('nav.library'), icon: <LibraryIcon size={20} />, testid: 'nav-library' },
  ] as const;
}

// A navigation link that keeps its translated accessible name, current-page
// state and visible focus in both the expanded pane and the icon rail. The
// rail hides the visible label, so it carries the shared tooltip; the
// expanded pane already shows the label and stays free of bubbles.
function NavLink({
  to,
  params,
  label,
  icon,
  testid,
  pathname,
  count,
  collapsed = false,
}: {
  to: string;
  params?: { playlistId: string };
  label: string;
  icon: React.ReactNode;
  testid?: string;
  pathname: string;
  count?: number;
  collapsed?: boolean;
}) {
  const currentPath = params == null ? to : to.replace('$playlistId', params.playlistId);
  const showCount = count != null && count > 0;
  const countId = showCount && testid != null ? `${testid}-count` : undefined;
  const link = (
    <Link
      to={to}
      params={params}
      className="sidebar-link"
      data-testid={testid}
      aria-current={pathname === currentPath ? 'page' : undefined}
      aria-label={label}
      aria-describedby={countId}
    >
      {icon}
      <span className="sidebar-label">{label}</span>
      {showCount ? <span className="sidebar-count" id={countId}>{count}</span> : null}
    </Link>
  );
  return collapsed ? <Tooltip label={label}>{link}</Tooltip> : link;
}

// Wraps a control in the shared tooltip only where its visible label is
// absent; label-bearing variants stay free of bubbles.
function TooltipWhen({ when, label, children }: { when: boolean; label: string; children: ReactElement }) {
  return when ? <Tooltip label={label}>{children}</Tooltip> : children;
}

function Sidebar({
  user,
  queueCount,
  pathname,
  collapsed,
  width,
  onToggleCollapse,
}: {
  user: User;
  queueCount: number;
  pathname: string;
  collapsed: boolean;
  width: number;
  onToggleCollapse: () => void;
}) {
  const { t } = useTranslation();
  const playlists = useQuery(playlistListQuery());
  const primaryNav = useNavItems();
  const collapseLabel = collapsed ? t('nav.expand') : t('nav.collapse');
  const collapseButton = (
    <button
      type="button"
      className="shell-tool"
      data-testid="nav-collapse"
      aria-label={collapseLabel}
      aria-expanded={!collapsed}
      onClick={onToggleCollapse}
    >
      {collapsed ? <ChevronsRightIcon size={18} /> : <ChevronsLeftIcon size={18} />}
      <span className="sidebar-label">{collapseLabel}</span>
    </button>
  );

  return (
    <aside
      id="listening-sidebar"
      className={`listening-sidebar theme-chrome hidden shrink-0 flex-col md:flex ${collapsed ? 'sidebar-rail' : ''}`}
      style={{ width: collapsed ? NAV_RAIL_WIDTH : width, '--sidebar-rail-width': `${NAV_RAIL_WIDTH}px` } as CSSProperties}
      data-testid="listening-sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <Link to="/" className="shell-brand" aria-label="Tanzin">
        <BrandGlyph size={34} />
        <span className="sidebar-label wordmark">Tanzin</span>
      </Link>
      <nav className="flex flex-col gap-1" aria-label={t('nav.catalogRegion')}>
        {primaryNav.map(({ to, label, icon, testid }) => (
          <NavLink key={to} to={to} label={label} icon={icon} testid={testid} pathname={pathname} collapsed={collapsed} />
        ))}
        <NavLink
          to="/queue"
          label={t('nav.queue')}
          icon={<QueueIcon size={20} />}
          testid="nav-queue"
          pathname={pathname}
          count={queueCount}
          collapsed={collapsed}
        />
      </nav>
      <nav
        className="mt-4 min-h-0 overflow-y-auto border-t border-[var(--border)] pt-3"
        aria-label={t('nav.libraryRegion')}
      >
        <NavLink
          to="/liked"
          label={t('nav.liked')}
          icon={<HeartIcon size={20} />}
          testid="nav-liked"
          pathname={pathname}
          collapsed={collapsed}
        />
        <NavLink
          to="/history"
          label={t('nav.history')}
          icon={<HistoryIcon size={20} />}
          testid="nav-history"
          pathname={pathname}
          collapsed={collapsed}
        />
        {user.role === 'admin' ? (
          <NavLink
            to="/admin"
            label={t('nav.admin')}
            icon={<ShieldIcon size={20} />}
            testid="nav-admin"
            pathname={pathname}
            collapsed={collapsed}
          />
        ) : null}
        {playlists.data?.slice(0, 6).map((playlist) => (
          <NavLink
            key={playlist.id}
            to="/playlists/$playlistId"
            params={{ playlistId: playlist.id }}
            label={playlist.name}
            icon={<LibraryIcon size={20} />}
            pathname={pathname}
            collapsed={collapsed}
          />
        ))}
      </nav>
      <div className="sidebar-footer">
        {collapsed ? <Tooltip label={collapseLabel}>{collapseButton}</Tooltip> : collapseButton}
        <AppearanceToggle collapsed={collapsed} />
        <div className="sidebar-account">
          <p className="sidebar-account-name truncate text-sm font-semibold text-paper" data-testid="sidebar-user-name">
            {user.displayName}
          </p>
          <SignOutButton className="shell-tool sidebar-signout" testid="logout" />
        </div>
      </div>
    </aside>
  );
}

// Shared sign-out control: one pending/error treatment for the desktop
// sidebar and the mobile header. Failure keeps the session and invites a
// retry.
function SignOutButton({ className, testid, compact = false }: { className?: string; testid: string; compact?: boolean }) {
  const { t } = useTranslation();
  const signOutMutation = useSignOut();
  const label = signOutMutation.isPending ? t('shell.signingOut') : t('shell.signOut');
  return (
    <span>
      {signOutMutation.isError ? (
        <p className="mt-1 text-xs text-clay-400" role="alert" data-testid={`${testid}-error`}>
          {signOutMutation.error.message}
        </p>
      ) : null}
      <TooltipWhen when={compact} label={label}>
        <button
          type="button"
          className={compact ? 'icon-btn' : className ?? 'btn btn-ghost'}
          data-testid={testid}
          aria-label={label}
          disabled={signOutMutation.isPending}
          onClick={() => signOutMutation.mutate()}
        >
          <LogoutIcon size={14} />
          {compact ? null : <span className="sidebar-label">{label}</span>}
        </button>
      </TooltipWhen>
    </span>
  );
}

function BottomNav({ pathname }: { pathname: string }) {
  const primaryNav = useNavItems();
  const { t } = useTranslation();
  return (
    <nav className="bottom-nav flex items-stretch md:hidden" aria-label={t('nav.primaryRegion')}>
      {primaryNav.map(({ to, label, icon, testid }) => (
        <Link key={to} to={to} className="bottom-nav-link" data-testid={testid}
          aria-current={pathname === to ? 'page' : undefined}>
          {icon}
          {label}
        </Link>
      ))}
    </nav>
  );
}

function CatalogSearch() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  return (
    <form role="search" className="header-search" onSubmit={(event) => {
      event.preventDefault();
      void navigate({ to: '/search', search: query.trim() ? { q: query.trim() } : {} });
    }}>
      <SearchIcon size={19} />
      <input
        type="search"
        aria-label={t('shell.searchLabel')}
        placeholder={t('shell.searchLabel')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
    </form>
  );
}

function ListeningHeader({ pathname }: { pathname: string }) {
  const { t } = useTranslation();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  return (
    <header className="listening-header">
      <Link to="/" className="shell-brand md:hidden">
        <BrandGlyph size={30} />
        <span className="wordmark">Tanzin</span>
      </Link>
      <button type="button"
        className={`header-icon ${canGoBack && pathname === '/queue' ? 'inline-flex' : 'hidden md:inline-flex'}`}
        aria-label={t('shell.goBack')}
        disabled={!canGoBack} onClick={() => router.history.back()}>
        <BackIcon />
      </button>
      {pathname !== '/search' ? <CatalogSearch /> : null}
      <div className="ml-auto flex items-center gap-1">
        <Tooltip label={t('shell.settings')}>
          <Link to="/settings" className="header-icon" aria-label={t('shell.settings')}
            aria-current={pathname === '/settings' ? 'page' : undefined} data-testid="nav-settings">
            <SettingsIcon />
          </Link>
        </Tooltip>
        <span className="md:hidden"><SignOutButton compact testid="logout-mobile" /></span>
      </div>
    </header>
  );
}

export function AppShell() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const queueCount = playerStore((state) => state.queue.entries.length);
  const hasCurrentEntry = playerStore(
    (state) => state.queue.entries.some((entry) => entry.uid === state.queue.currentUid),
  );
  // The new-tab playback choice stays open until the listener picks a mode;
  // ordinary navigation never re-asks.
  const linkPrompt = playerStore((state) => state.link.prompt);
  const mainRef = useRef<HTMLElement>(null);
  const navigate = useNavigate();
  const identity = useQuery(meQuery());
  const user = identity.data as User | null | undefined;
  const { t } = useTranslation();

  // Device-local layout: navigation width and collapse, lyrics pane width
  // and open state. Writes are debounced so pointer drags do not hammer
  // storage.
  const [layout, setLayout] = useState<LayoutPrefs>(() => loadLayoutPrefs());
  useEffect(() => {
    const persist = () => saveLayoutPrefs(layout);
    const timer = window.setTimeout(persist, 300);
    window.addEventListener('pagehide', persist);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', persist);
    };
  }, [layout]);

  const viewportWidth = useViewportWidth();
  const paneFits = useMediaQuery(LYRICS_PANE_QUERY);
  // One visible lyrics view: while Now Playing is open the pane stands down
  // and the inline lyrics carry the track.
  const paneVisible = layout.lyricsOpen && paneFits && pathname !== '/queue' && hasCurrentEntry;
  const navMax = paneVisible ? clampNavWidth(viewportWidth - CONTENT_MIN_WIDTH - LYRICS_MIN_WIDTH) : NAV_MAX_WIDTH;
  const navWidth = layout.navCollapsed ? NAV_RAIL_WIDTH : Math.min(layout.navWidth, navMax);
  const lyricsMax = clampLyricsWidth(viewportWidth - CONTENT_MIN_WIDTH - navWidth);
  const lyricsWidth = Math.min(layout.lyricsWidth, lyricsMax);

  useGlobalPlaybackKeys();

  // Bind the player and its device-local snapshot to the authenticated
  // account whenever the resolved identity changes, including on a plain
  // reload where the session cookie is still valid.
  const accountId = user?.id;
  useEffect(() => {
    if (accountId == null) return;
    const bound = player.boundAccountId();
    if (bound === accountId) return;
    player.resetForAccountChange(bound);
    player.restoreForAccount(accountId);
  }, [accountId]);

  // Reset the scroll surface per route, like a native catalog app.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [pathname]);

  // A session that expires mid-use or an explicit sign-out flips the
  // identity to signed-out; the shell recovers visibly by returning to the
  // sign-in view with the matching explanation.
  useEffect(() => {
    if (user === null) {
      player.handleSessionLost();
      void navigate({
        to: '/login',
        search: { reason: consumeIntentionalSignOut() ? 'signedout' : 'expired' },
        replace: true,
      });
    }
  }, [user, navigate]);

  if (user == null) return null;

  return (
    <div className="flex h-dvh flex-col">
      <div className="flex min-h-0 flex-1">
        <Sidebar
          user={user}
          queueCount={queueCount}
          pathname={pathname}
          collapsed={layout.navCollapsed}
          width={navWidth}
          onToggleCollapse={() =>
            setLayout((previous) => ({ ...previous, navCollapsed: !previous.navCollapsed }))
          }
        />
        {layout.navCollapsed ? null : (
          <PaneDivider
            className="hidden md:block"
            growDirection="east"
            label={t('nav.resize')}
            controls="listening-sidebar"
            width={navWidth}
            minWidth={NAV_MIN_WIDTH}
            maxWidth={navMax}
            onWidthDelta={(delta) =>
              setLayout((previous) => ({
                ...previous, navWidth: Math.min(navMax, clampNavWidth(Math.min(previous.navWidth, navMax) + delta)),
              }))
            }
            onReset={() => setLayout((previous) => ({ ...previous, navWidth: NAV_DEFAULT_WIDTH }))}
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <ListeningHeader pathname={pathname} />
          <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto" data-testid="main-scroll">
            <div key={pathname} className="route-enter listening-content">
              <Outlet />
            </div>
          </main>
        </div>
        {paneVisible ? (
          <>
            <PaneDivider
              className="hidden lg:block"
              growDirection="west"
              label={t('lyrics.resize')}
              controls="listening-lyrics"
              width={lyricsWidth}
              minWidth={LYRICS_MIN_WIDTH}
              maxWidth={lyricsMax}
              onWidthDelta={(delta) =>
                setLayout((previous) => ({
                  ...previous, lyricsWidth: Math.min(lyricsMax, clampLyricsWidth(Math.min(previous.lyricsWidth, lyricsMax) + delta)),
                }))
              }
              onReset={() => setLayout((previous) => ({ ...previous, lyricsWidth: LYRICS_DEFAULT_WIDTH }))}
            />
            <LyricsPane
              width={lyricsWidth}
              onClose={() => setLayout((previous) => ({ ...previous, lyricsOpen: false }))}
            />
          </>
        ) : null}
      </div>
      {pathname !== '/queue' ? (
        <PlayerBar
          lyricsPane={{
            available: paneFits,
            open: layout.lyricsOpen,
            onToggle: () => setLayout((previous) => ({ ...previous, lyricsOpen: !previous.lyricsOpen })),
          }}
        />
      ) : null}
      <BottomNav pathname={pathname} />
      {linkPrompt ? <TabPlaybackDialog /> : null}
    </div>
  );
}

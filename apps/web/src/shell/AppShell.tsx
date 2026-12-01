import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useCanGoBack, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { meQuery, playlistListQuery } from '../api/queries';
import { consumeIntentionalSignOut, useSignOut } from '../session/session';
import {
  BrandGlyph,
  HeartIcon,
  HistoryIcon,
  LibraryIcon,
  LogoutIcon,
  QueueIcon,
  SearchIcon,
  ShieldIcon,
} from '../components/icons';
import { PlayerBar } from '../components/PlayerBar';
import { AppearanceToggle } from '../appearance/AppearanceControls';
import { BackIcon, HomeIcon, SettingsIcon } from './icons';
import type { User } from '../api/client/types.gen';

// Global space toggles playback when focus rests on the browsing surface,
// never while typing or on interactive controls that own the key.
function useGlobalPlaybackKeys() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName ?? '';
      const interactive = ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tagName);
      if (interactive || target?.isContentEditable) return;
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

function Sidebar({ user, queueCount, pathname }: { user: User; queueCount: number; pathname: string }) {
  const { t } = useTranslation();
  const playlists = useQuery(playlistListQuery());
  const primaryNav = useNavItems();
  return (
    <aside className="listening-sidebar theme-chrome hidden w-52 shrink-0 flex-col md:flex lg:w-56">
      <Link to="/" className="shell-brand">
        <BrandGlyph size={34} />
        <span className="wordmark">Tanzin</span>
      </Link>
      <nav className="flex flex-col gap-1 px-3" aria-label={t('nav.catalogRegion')}>
        {primaryNav.map(({ to, label, icon, testid }) => (
          <Link key={to} to={to} className="sidebar-link" data-testid={testid}
            aria-current={pathname === to ? 'page' : undefined}>
            {icon}
            {label}
          </Link>
        ))}
        <Link to="/queue" className="sidebar-link" data-testid="nav-queue"
          aria-current={pathname === '/queue' ? 'page' : undefined}>
          <QueueIcon size={20} />
          {t('nav.queue')}
          {queueCount > 0 ? <span className="sidebar-count">{queueCount}</span> : null}
        </Link>
      </nav>
      <nav className="mt-4 min-h-0 overflow-y-auto border-t border-[var(--border)] px-3 pt-3" aria-label={t('nav.libraryRegion')}>
        <Link to="/liked" className="sidebar-link" data-testid="nav-liked" aria-current={pathname === '/liked' ? 'page' : undefined}>
          <HeartIcon /> {t('nav.liked')}
        </Link>
        <Link to="/history" className="sidebar-link" data-testid="nav-history" aria-current={pathname === '/history' ? 'page' : undefined}>
          <HistoryIcon /> {t('nav.history')}
        </Link>
        {user.role === 'admin' ? (
          <Link to="/admin" className="sidebar-link" data-testid="nav-admin" aria-current={pathname === '/admin' ? 'page' : undefined}>
            <ShieldIcon /> {t('nav.admin')}
          </Link>
        ) : null}
        {playlists.data?.slice(0, 6).map((playlist) => (
          <Link key={playlist.id} to="/playlists/$playlistId" params={{ playlistId: playlist.id }} className="sidebar-link">
            <LibraryIcon /><span className="truncate">{playlist.name}</span>
          </Link>
        ))}
      </nav>
      <div className="sidebar-footer">
        <AppearanceToggle />
        <div className="sidebar-account">
          <p className="truncate text-sm font-semibold text-paper" data-testid="sidebar-user-name">{user.displayName}</p>
          <SignOutButton className="sidebar-signout" testid="logout" />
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
    <span className={className != null && className.includes('w-full') ? 'block' : undefined}>
      {signOutMutation.isError ? (
        <p className="mt-1 text-xs text-clay-400" role="alert" data-testid={`${testid}-error`}>
          {signOutMutation.error.message}
        </p>
      ) : null}
      <button
        type="button"
        className={compact ? 'icon-btn' : className ?? 'btn btn-ghost'}
        data-testid={testid}
        aria-label={compact ? label : undefined}
        disabled={signOutMutation.isPending}
        onClick={() => signOutMutation.mutate()}
      >
        <LogoutIcon size={14} />
        {compact ? null : label}
      </button>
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
        <Link to="/settings" className="header-icon" aria-label={t('shell.settings')} title={t('shell.settings')}
          aria-current={pathname === '/settings' ? 'page' : undefined} data-testid="nav-settings">
          <SettingsIcon />
        </Link>
        <span className="md:hidden"><SignOutButton compact testid="logout-mobile" /></span>
      </div>
    </header>
  );
}

export function AppShell() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const queueCount = playerStore((state) => state.queue.entries.length);
  const mainRef = useRef<HTMLElement>(null);
  const navigate = useNavigate();
  const identity = useQuery(meQuery());
  const user = identity.data as User | null | undefined;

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
        <Sidebar user={user} queueCount={queueCount} pathname={pathname} />
        <div className="flex min-w-0 flex-1 flex-col">
          <ListeningHeader pathname={pathname} />
          <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto" data-testid="main-scroll">
            <div key={pathname} className="route-enter listening-content">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
      {pathname !== '/queue' ? <PlayerBar /> : null}
      <BottomNav pathname={pathname} />
    </div>
  );
}

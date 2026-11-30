import { useEffect, useRef } from 'react';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { meQuery } from '../api/queries';
import { consumeIntentionalSignOut, useSignOut } from '../session/session';
import {
  BrandGlyph,
  HeartIcon,
  HistoryIcon,
  HomeIcon,
  LibraryIcon,
  LogoutIcon,
  QueueIcon,
  SearchIcon,
  ShieldIcon,
} from '../components/icons';
import { PlayerBar } from '../components/PlayerBar';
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

function NavItem({
  to,
  label,
  icon,
  testid,
  active,
}: {
  to: '/' | '/library' | '/liked' | '/history' | '/admin' | '/search' | '/queue';
  label: string;
  icon: React.ReactNode;
  testid: string;
  active: boolean;
}) {
  return (
    <Link
      to={to}
      className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-semibold transition ${
        active ? 'bg-white/8 text-brass-300' : 'text-paper-dim hover:bg-white/5 hover:text-paper'
      }`}
      data-testid={testid}
      aria-current={active ? 'page' : undefined}
    >
      {icon}
      {label}
    </Link>
  );
}

function Sidebar({ user, queueCount, pathname }: { user: User; queueCount: number; pathname: string }) {
  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r border-white/8 bg-ink-900/60 md:flex">
      <div className="flex items-center gap-2.5 px-5 pb-5 pt-6">
        <BrandGlyph size={30} />
        <div>
          <p className="wordmark text-lg leading-none text-paper">Tanzin</p>
          <p className="overline mt-1">Private listening</p>
        </div>
      </div>
      <nav className="flex flex-col gap-1 px-3" aria-label="Catalog">
        <NavItem to="/" label="Home" icon={<HomeIcon />} testid="nav-home" active={pathname === '/'} />
        <NavItem
          to="/library"
          label="Library"
          icon={<LibraryIcon />}
          testid="nav-library"
          active={pathname === '/library'}
        />
        <NavItem to="/search" label="Search" icon={<SearchIcon />} testid="nav-search" active={pathname === '/search'} />
        <NavItem
          to="/queue"
          label={queueCount > 0 ? `Queue (${queueCount})` : 'Queue'}
          icon={<QueueIcon />}
          testid="nav-queue"
          active={pathname === '/queue'}
        />
      </nav>
      <nav className="mt-6 flex flex-col gap-1 px-3" aria-label="Personal">
        <NavItem to="/liked" label="Liked tracks" icon={<HeartIcon />} testid="nav-liked" active={pathname === '/liked'} />
        <NavItem to="/history" label="History" icon={<HistoryIcon />} testid="nav-history" active={pathname === '/history'} />
        {user.role === 'admin' ? (
          <NavItem to="/admin" label="Admin" icon={<ShieldIcon />} testid="nav-admin" active={pathname === '/admin'} />
        ) : null}
      </nav>
      <div className="mt-auto border-t border-white/8 p-4">
        <p className="truncate text-sm font-semibold text-paper" data-testid="sidebar-user-name">
          {user.displayName}
        </p>
        <p className="truncate text-xs text-paper-faint">
          {user.username} {user.role === 'admin' ? <span className="text-brass-300">admin</span> : null}
        </p>
        <SignOutButton className="btn btn-ghost mt-3 w-full justify-center gap-2 py-1.5 text-xs" testid="logout" />
      </div>
    </aside>
  );
}

// Shared sign-out control: one pending/error treatment for the desktop
// sidebar and the mobile header. Failure keeps the session and invites a
// retry.
function SignOutButton({ className, testid, compact = false }: { className?: string; testid: string; compact?: boolean }) {
  const signOutMutation = useSignOut();
  const label = signOutMutation.isPending ? 'Signing out' : 'Sign out';
  return (
    <span className={className != null && className.includes('w-full') ? 'block' : undefined}>
      {signOutMutation.isError ? (
        <p className="mt-1 text-xs text-clay-400" role="alert" data-testid={`${testid}-error`}>
          {signOutMutation.error.message}
        </p>
      ) : null}
      <button
        type="button"
        className={compact ? 'icon-btn' : `btn btn-ghost mt-2 justify-center gap-2 py-1.5 text-xs ${className ?? ''}`}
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
  return (
    <nav className="flex items-stretch border-t border-white/8 bg-ink-900/95 backdrop-blur md:hidden" aria-label="Primary">
      {(
        [
          { to: '/', label: 'Home', icon: <HomeIcon />, testid: 'nav-home' },
          { to: '/library', label: 'Library', icon: <LibraryIcon />, testid: 'nav-library' },
          { to: '/search', label: 'Search', icon: <SearchIcon />, testid: 'nav-search' },
          { to: '/queue', label: 'Queue', icon: <QueueIcon />, testid: 'nav-queue' },
        ] as const
      ).map((item) => (
        <Link
          key={item.to}
          to={item.to}
          className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[0.65rem] font-semibold ${
            pathname === item.to ? 'text-brass-300' : 'text-paper-dim'
          }`}
          data-testid={item.testid}
          aria-current={pathname === item.to ? 'page' : undefined}
        >
          {item.icon}
          {item.label}
        </Link>
      ))}
    </nav>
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
          <header className="flex items-center gap-2 border-b border-white/8 bg-ink-900/60 px-4 py-3 md:hidden">
            <BrandGlyph size={24} />
            <p className="wordmark text-base text-paper">Tanzin</p>
            <div className="ml-auto">
              <SignOutButton compact testid="logout-mobile" />
            </div>
          </header>
          <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto" data-testid="main-scroll">
            <div key={pathname} className="route-enter mx-auto w-full max-w-6xl px-4 pb-10 pt-6 sm:px-6">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
      <PlayerBar />
      <BottomNav pathname={pathname} />
    </div>
  );
}

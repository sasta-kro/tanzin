// The shared add-to-playlist chooser: one dialog opened from any track
// surface. Choice lists the owned playlists with parent context and the
// shared name matcher, the destination lookup drives an explicit append or
// add-again, conflicts demand a refreshed destination, a deleted
// destination recovers back to a refreshed list, and an account change
// dismisses the chooser and drops stale completions.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { PlaylistDetail, PlaylistSummary, Track } from '../api/client/types.gen';
import { addToPlaylistStore, AddToPlaylistDialog } from './AddToPlaylistDialog';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Untyped handles keep the test doubles free of the generated client's
// strict response unions.
const apiMocks = vi.hoisted(() => ({
  getPlaylist: vi.fn(),
  setPlaylistTracks: vi.fn(),
  createPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  renamePlaylist: vi.fn(),
  updatePlaylistOrganization: vi.fn(),
}));

const fixtures = vi.hoisted(() => {
  const track: Track = {
    id: 't-1',
    title: 'Tideglass',
    artist: 'Hana Meridian',
    album: 'Salt Maps',
    durationMs: 184000,
  };
  const userA = { id: 'acct-a', username: 'bob', displayName: 'Bob', role: 'listener' as const };
  const userB = { id: 'acct-b', username: 'maya', displayName: 'Maya', role: 'listener' as const };
  const playlists: PlaylistSummary[] = [
    { id: 'p-drive', name: 'Evening Drive', trackCount: 4, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-workout', name: 'Workout', trackCount: 9, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-chill-root', name: 'Chill Mix', trackCount: 6, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-chill-nested', name: 'Chill Mix', parentId: 'p-workout', trackCount: 3, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  const state = {
    list: playlists as PlaylistSummary[],
    listFailed: false,
    detailViews: {} as Record<string, PlaylistDetail>,
  };
  const detailFor = (playlistId: string): PlaylistDetail => {
    const explicit = state.detailViews[playlistId];
    if (explicit != null) return explicit;
    const summary = state.list.find((entry) => entry.id === playlistId);
    if (summary == null) return { id: playlistId, name: 'Ghost', trackCount: 0, revision: 'rX', updatedAt: '', tracks: [] };
    const tracks: Track[] =
      playlistId === 'p-drive'
        ? [{ id: 't-1', title: 'Tideglass', artist: 'Hana Meridian', album: 'Salt Maps', durationMs: 184000 }]
        : [{ id: 't-9', title: 'Low Water Light', artist: 'Hana Meridian', album: 'Salt Maps', durationMs: 200000 }];
    return {
      id: playlistId,
      name: summary.name,
      trackCount: tracks.length,
      revision: 'r-observed',
      updatedAt: summary.updatedAt,
      tracks,
      parentId: summary.parentId,
    };
  };
  return { track, userA, userB, playlists, state, detailFor };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <a href="#library" {...rest}>{children}</a>
  ),
}));

vi.mock('../api', () => apiMocks);

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    meQuery: () => ({
      queryKey: ['test', 'me'],
      queryFn: async () => fixtures.userA,
      staleTime: Infinity,
      retry: false,
    }),
    playlistListQuery: () => ({
      queryKey: ['test', 'playlists'],
      queryFn: async () => {
        if (fixtures.state.listFailed) throw new Error('The request failed. Check the connection and try again.');
        return fixtures.state.list;
      },
      staleTime: Infinity,
    }),
    playlistDetailQuery: (playlistId: string) => ({
      queryKey: ['test', 'playlist', playlistId],
      queryFn: async () => null,
      staleTime: Infinity,
    }),
  };
});

const mockedGetPlaylist = apiMocks.getPlaylist;
const mockedSetTracks = apiMocks.setPlaylistTracks;

// Plain response shapes: the chooser reads response.status and data only.
const okDetail = (detail: PlaylistDetail) => ({ data: detail, error: undefined });
const notFound = () => ({ data: undefined, error: undefined, response: { status: 404 } });
const conflictDetail = () => ({ data: undefined, error: undefined, response: { status: 409 } });

interface AppendCall {
  path: { id: string };
  body: { trackIds: string[]; revision: string };
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];
let queryClient: QueryClient;

// The chooser portals to document.body, so every query runs against the
// document, not the mount container.
const q = (testid: string): Element | null => document.querySelector(`[data-testid="${testid}"]`);
const options = () => [...document.querySelectorAll('[data-testid="add-to-playlist-option"]')];

async function flush(rounds = 6): Promise<void> {
  for (let step = 0; step < rounds; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

async function renderChooser(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AddToPlaylistDialog />
      </QueryClientProvider>,
    );
  });
  await flush();
  return container;
}

async function openChooser(opener?: HTMLElement): Promise<void> {
  await act(async () => {
    if (opener != null) opener.focus();
    addToPlaylistStore.getState().open(fixtures.track, fixtures.userA.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
  expect(q('add-to-playlist-dialog')).not.toBeNull();
}

async function choose(destinationId: string): Promise<void> {
  const row = options().find((entry) => entry.getAttribute('data-playlist-id') === destinationId);
  expect(row, `missing destination option ${destinationId}`).not.toBeNull();
  await act(async () => {
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
  expect(q('add-to-playlist-confirm')).not.toBeNull();
}

async function click(testid: string): Promise<void> {
  const button = q(testid);
  expect(button, `missing control ${testid}`).not.toBeNull();
  await act(async () => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

async function type(value: string): Promise<void> {
  const input = q('add-to-playlist-search') as HTMLInputElement | null;
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input?.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

async function keyPress(testid: string, key: string): Promise<void> {
  const target = q(testid);
  expect(target, `missing target ${testid}`).not.toBeNull();
  await act(async () => {
    target?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

beforeEach(() => {
  fixtures.state.list = fixtures.playlists;
  fixtures.state.listFailed = false;
  fixtures.state.detailViews = {};
  addToPlaylistStore.setState({ track: null, accountId: null });
  mockedGetPlaylist.mockReset();
  mockedSetTracks.mockReset();
  mockedGetPlaylist.mockImplementation(async ({ path }) => {
    if (fixtures.state.list.every((entry) => entry.id !== path.id)) {
      return notFound();
    }
    return okDetail(fixtures.detailFor(path.id));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  addToPlaylistStore.setState({ track: null, accountId: null });
  for (const { root, container } of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});

describe('add-to-playlist chooser', () => {
  it('lists the owned playlists with counts and parent context for nested duplicates', async () => {
    await renderChooser();
    await openChooser();
    const rows = options();
    expect(rows.length).toBe(4);
    const nested = rows.find((row) => row.getAttribute('data-playlist-id') === 'p-chill-nested');
    expect(nested?.textContent).toContain('in Workout');
    const rootRow = rows.find((row) => row.getAttribute('data-playlist-id') === 'p-chill-root');
    expect(rootRow?.textContent).not.toContain('in Workout');
    expect(rows[0]?.textContent).toContain('4');
  });

  it('filters through the shared name matcher and reports misses', async () => {
    await renderChooser();
    await openChooser();
    await type('chill');
    expect(options().length).toBe(2);
    await type('zzz');
    expect(q('add-to-playlist-no-matches')?.textContent).toContain('No playlists match zzz');
    await click('add-to-playlist-search-clear');
    expect(options().length).toBe(4);
  });

  it('picks the first visible row with Enter', async () => {
    await renderChooser();
    await openChooser();
    await type('evening');
    await keyPress('add-to-playlist-search', 'Enter');
    expect(q('add-to-playlist-destination')?.textContent).toBe('Evening Drive');
  });

  it('links to the Library when the account has no playlists', async () => {
    fixtures.state.list = [];
    await renderChooser();
    await openChooser();
    const empty = q('add-to-playlist-empty');
    expect(empty?.textContent).toContain('No playlists yet.');
    expect(q('add-to-playlist-open-library')).not.toBeNull();
  });

  it('recovers the playlist list through retry after a failure', async () => {
    fixtures.state.listFailed = true;
    await renderChooser();
    await openChooser();
    expect(q('add-to-playlist-list-error')?.textContent).toContain('request failed');
    expect(options().length).toBe(0);
    fixtures.state.listFailed = false;
    // The retry button lives inside the error state.
    const retry = q('add-to-playlist-list-error')?.querySelector('button');
    await act(async () => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(options().length).toBe(4);
  });

  it('appends to the observed order and surfaces success', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    mockedSetTracks.mockResolvedValueOnce(
      okDetail({ ...fixtures.detailFor('p-workout'), revision: 'r-next' }),
    );
    await click('add-to-playlist-add');
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
    const call = mockedSetTracks.mock.calls[0][0] as AppendCall;
    expect(call.path).toEqual({ id: 'p-workout' });
    expect(call.body.trackIds).toEqual(['t-9', 't-1']);
    expect(call.body.revision).toBe('r-observed');
    expect(q('add-to-playlist-added')?.textContent).toContain('Added Tideglass to Workout');
    expect(q('add-to-playlist-done')).not.toBeNull();
  });

  it('collapses a rapid double submission into one write', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockedSetTracks.mockImplementationOnce(async () => {
      await gate;
      return okDetail(fixtures.detailFor('p-workout'));
    });
    await click('add-to-playlist-add');
    const add = q('add-to-playlist-add') as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await act(async () => {
      add.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      add.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
    expect(q('add-to-playlist-added')).not.toBeNull();
  });

  it('requires an explicit add-again when the track is already present', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-drive');
    expect(q('add-to-playlist-present')?.textContent).toContain('already in Evening Drive');
    expect(q('add-to-playlist-add')?.textContent).toContain('Add again');
    expect(mockedSetTracks).not.toHaveBeenCalled();
    mockedSetTracks.mockResolvedValueOnce(
      okDetail(fixtures.detailFor('p-drive')),
    );
    await click('add-to-playlist-add');
    const call = mockedSetTracks.mock.calls[0][0] as AppendCall;
    // The duplicate append keeps both occurrences in the observed order.
    expect(call.body.trackIds).toEqual(['t-1', 't-1']);
    expect(q('add-to-playlist-added')).not.toBeNull();
  });

  it('on a conflict refreshes the destination and waits for an explicit retry', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    expect(mockedGetPlaylist).toHaveBeenCalledTimes(1);
    mockedSetTracks.mockResolvedValueOnce(
      conflictDetail(),
    );
    await click('add-to-playlist-add');
    expect(q('add-to-playlist-error')?.textContent).toContain('changed while editing');
    expect(q('add-to-playlist-reload')).not.toBeNull();
    expect(mockedGetPlaylist).toHaveBeenCalledTimes(1); // nothing automatic
    await click('add-to-playlist-reload');
    expect(mockedGetPlaylist).toHaveBeenCalledTimes(2);
    // The refreshed list still lacks the track, so the explicit add waits.
    expect(q('add-to-playlist-add')?.textContent).toContain('Add');
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
  });

  it('reports a deleted destination and returns to a refreshed list', async () => {
    await renderChooser();
    await openChooser();
    // The destination disappears between the choice list and the lookup.
    fixtures.state.list = [];
    await choose('p-workout');
    expect(q('add-to-playlist-missing')?.textContent).toContain('no longer available');
    await click('add-to-playlist-back-to-list');
    await flush(10);
    // The refreshed choice list answers the new reality: no playlists.
    expect(q('add-to-playlist-empty')).not.toBeNull();
    expect(options().length).toBe(0);
  });

  it('forgets the previous session and reopens on the choice list', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    await keyPress('add-to-playlist-dialog', 'Escape');
    expect(q('add-to-playlist-dialog')).toBeNull();
    await openChooser();
    // The closed chooser dropped the picked destination entirely.
    expect(q('add-to-playlist-search')).not.toBeNull();
    expect(q('add-to-playlist-confirm')).toBeNull();
    await choose('p-chill-root');
    expect(q('add-to-playlist-destination')?.textContent).toBe('Chill Mix');
  });

  it('offers a recoverable retry when the lookup fails', async () => {
    await renderChooser();
    await openChooser();
    let fail = true;
    mockedGetPlaylist.mockImplementation(async () => {
      if (fail) throw new Error('The request failed. Check the connection and try again.');
      return okDetail(fixtures.detailFor('p-workout'));
    });
    await choose('p-workout');
    expect(q('add-to-playlist-error')?.textContent).toContain('request failed');
    fail = false;
    await click('add-to-playlist-retry-lookup');
    expect(q('add-to-playlist-add')).not.toBeNull();
  });

  it('returns to the choices from the confirm view with Back', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    await click('add-to-playlist-back');
    expect(q('add-to-playlist-search')).not.toBeNull();
    expect(q('add-to-playlist-confirm')).toBeNull();
  });

  it('closes on Escape and returns focus to the opener', async () => {
    const container = await renderChooser();
    const opener = document.createElement('button');
    opener.textContent = 'row trigger';
    container.appendChild(opener);
    await openChooser(opener);
    expect(document.activeElement).toBe(q('add-to-playlist-dialog'));
    await keyPress('add-to-playlist-dialog', 'Escape');
    expect(q('add-to-playlist-dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(addToPlaylistStore.getState().track).toBeNull();
  });

  it('keeps Tab focus inside the dialog', async () => {
    await renderChooser();
    await openChooser();
    const panel = q('add-to-playlist-dialog') as HTMLElement;
    const tabbable = () => [
      ...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]'),
    ];
    expect(tabbable().length).toBeGreaterThan(1);
    await act(async () => {
      const last = tabbable().at(-1) as HTMLElement;
      last.focus();
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(tabbable()[0]);
    await act(async () => {
      tabbable()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(tabbable().at(-1));
  });

  it('walks into the controls from the panel surface in both Tab directions', async () => {
    await renderChooser();
    await openChooser();
    const panel = q('add-to-playlist-dialog') as HTMLElement;
    expect(document.activeElement).toBe(panel);
    await act(async () => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const tabbable = () => [
      ...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]'),
    ];
    expect(document.activeElement).toBe(tabbable().at(-1));
    await act(async () => {
      panel.focus();
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(tabbable()[0]);
  });

  it('gates the append after a conflict until an explicit reload delivers a fresh observation', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    mockedSetTracks.mockResolvedValueOnce(conflictDetail());
    await click('add-to-playlist-add');
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
    // The rejected observation disables Add, and even a forced activation
    // cannot resend against the revision the server already refused.
    const add = q('add-to-playlist-add') as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await act(async () => {
      add.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      add.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
    // An explicit reload observes the playlist again; the next append rides
    // the fresh revision and stays an explicit action.
    fixtures.state.detailViews['p-workout'] = {
      ...fixtures.detailFor('p-workout'),
      revision: 'r-fresh',
    };
    await click('add-to-playlist-reload');
    expect((q('add-to-playlist-add') as HTMLButtonElement).disabled).toBe(false);
    mockedSetTracks.mockResolvedValueOnce(
      okDetail({ ...fixtures.detailFor('p-workout'), revision: 'r-after-fresh' }),
    );
    await click('add-to-playlist-add');
    expect(mockedSetTracks).toHaveBeenCalledTimes(2);
    const call = mockedSetTracks.mock.calls[1][0] as AppendCall;
    expect(call.body.revision).toBe('r-fresh');
    expect(call.body.trackIds).toEqual(['t-9', 't-1']);
    expect(q('add-to-playlist-added')).not.toBeNull();
  });

  it('recovers a destination that vanishes during the write as missing', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    // The write itself answers 404: the playlist was deleted while the
    // append traveled.
    mockedSetTracks.mockResolvedValueOnce(notFound());
    await click('add-to-playlist-add');
    expect(q('add-to-playlist-missing')?.textContent).toContain('no longer available');
    fixtures.state.list = [];
    await click('add-to-playlist-back-to-list');
    await flush(10);
    expect(q('add-to-playlist-empty')).not.toBeNull();
  });

  it('refuses an append when the account changed between lookup and write', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    // The account flips and the click travels in the same batch, before any
    // effect can close the chooser: the write must refuse synchronously.
    await act(async () => {
      queryClient.setQueryData(['test', 'me'], fixtures.userB);
      const add = q('add-to-playlist-add') as HTMLElement;
      add.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(mockedSetTracks).not.toHaveBeenCalled();
    expect(q('add-to-playlist-dialog')).toBeNull();
  });

  it('renders nothing for a request bound to another account', async () => {
    await renderChooser();
    await act(async () => {
      addToPlaylistStore.getState().open(fixtures.track, 'acct-elsewhere');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(q('add-to-playlist-dialog')).toBeNull();
    await flush();
    expect(q('add-to-playlist-dialog')).toBeNull();
    expect(addToPlaylistStore.getState().track).toBeNull();
  });

  it('drops the request when the shell unmounts, even for a same-account sign-in', async () => {
    // The authenticated shell conditionally renders the chooser; a lost
    // session makes it render null, which unmounts the dialog without the
    // dialog ever seeing an identity update.
    const MountedShell = ({ mounted }: { mounted: boolean }) => (mounted ? <AddToPlaylistDialog /> : null);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const shellClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const shellRoot = createRoot(container);
    roots.push({ root: shellRoot, container });
    await act(async () => {
      shellRoot.render(
        <QueryClientProvider client={shellClient}>
          <MountedShell mounted />
        </QueryClientProvider>,
      );
    });
    await flush();
    await openChooser();
    expect(q('add-to-playlist-dialog')).not.toBeNull();
    await act(async () => {
      shellRoot.render(
        <QueryClientProvider client={shellClient}>
          <MountedShell mounted={false} />
        </QueryClientProvider>,
      );
    });
    expect(addToPlaylistStore.getState().track).toBeNull();
    expect(addToPlaylistStore.getState().accountId).toBeNull();
    // Signing back in to the same account remounts the shell: no stale
    // chooser reopens.
    await act(async () => {
      shellRoot.render(
        <QueryClientProvider client={shellClient}>
          <MountedShell mounted />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(q('add-to-playlist-dialog')).toBeNull();
  });

  it('returns orphaned focus to the dialog when a reload removes the focused control', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    mockedSetTracks.mockResolvedValueOnce(conflictDetail());
    await click('add-to-playlist-add');
    const reload = q('add-to-playlist-reload') as HTMLElement;
    reload.focus();
    await click('add-to-playlist-reload');
    // The loading state removed the focused Reload control; focus must sit
    // back inside the dialog, not on the page body.
    const panel = q('add-to-playlist-dialog') as HTMLElement;
    expect(panel.contains(document.activeElement)).toBe(true);
    expect((q('add-to-playlist-add') as HTMLButtonElement).disabled).toBe(false);
  });

  it('resolves same-name destinations by their id', async () => {
    await renderChooser();
    await openChooser();
    // Two playlists share the name Chill Mix; the nested one carries the
    // parent context and the append must land on exactly that id.
    await choose('p-chill-nested');
    expect(q('add-to-playlist-destination')?.textContent).toContain('Chill Mix');
    expect(q('add-to-playlist-confirm')?.textContent).toContain('in Workout');
    mockedSetTracks.mockResolvedValueOnce(
      okDetail({ ...fixtures.detailFor('p-chill-nested'), revision: 'r-next' }),
    );
    await click('add-to-playlist-add');
    const call = mockedSetTracks.mock.calls[0][0] as AppendCall;
    expect(call.path).toEqual({ id: 'p-chill-nested' });
    expect(call.body.trackIds).toEqual(['t-9', 't-1']);
    expect(q('add-to-playlist-added')).not.toBeNull();
  });

  it('dismisses itself when the signed-in account changes', async () => {
    await renderChooser();
    await openChooser();
    await act(async () => {
      queryClient.setQueryData(['test', 'me'], fixtures.userB);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('add-to-playlist-dialog')).toBeNull();
    expect(addToPlaylistStore.getState().track).toBeNull();
  });

  it('drops a completion that lands after an account change', async () => {
    await renderChooser();
    await openChooser();
    await choose('p-workout');
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockedSetTracks.mockImplementationOnce(async () => {
      await gate;
      return okDetail(fixtures.detailFor('p-workout'));
    });
    await click('add-to-playlist-add');
    await act(async () => {
      queryClient.setQueryData(['test', 'me'], fixtures.userB);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('add-to-playlist-dialog')).toBeNull();
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    // The write completed, but the closed chooser surfaces nothing for the
    // next account.
    expect(mockedSetTracks).toHaveBeenCalledTimes(1);
    expect(q('add-to-playlist-added')).toBeNull();
  });
});

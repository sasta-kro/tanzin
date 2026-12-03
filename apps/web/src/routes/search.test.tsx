// Catalog search navigation: type filters over the cached catalog response,
// owned playlist matches with parent context, independent retry states per
// source, and recent committed searches scoped to the account.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { clearRecentSearches, getRecentSearches } from '../session/recentSearches';
import { clearRecentSelections, getRecentSelections } from '../session/recentSelections';
import { SearchPage } from './search';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures = vi.hoisted(() => {
  const night = { id: 'tr-night', title: 'Nightdrive', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Café Lights', albumId: 'al-1', trackNumber: 2, durationMs: 96000 };
  const tide = { id: 'tr-tide', title: 'Low Tide', artist: 'Marea', artistId: 'ar-m', album: 'Saltwater', albumId: 'al-2', trackNumber: 1, durationMs: 84000 };
  return {
    tracks: [night, tide],
    night,
    tide,
    albums: [{ id: 'al-1', name: 'Café Lights', artist: 'Kesh Harbor', artistId: 'ar-k' }],
    artists: [{ id: 'ar-k', name: 'Kesh Harbor' }],
    playlists: [
      { id: 'pl-parent', name: 'Evening Mix', trackCount: 4, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'pl-child', name: 'Evening Drive', trackCount: 2, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z', parentId: 'pl-parent' },
    ],
  };
});

const catalogFetches = vi.hoisted(() => ({ count: 0, fail: false, playlistFail: false }));

const personalState = vi.hoisted(() => ({
  historyFail: false,
  likesFail: false,
  retiredTracks: [] as string[],
  historyEvents: [] as Array<{ occurrenceId: string; occurredAt: string; listenedMs: number; track: { id: string; title: string; artist: string; artistId?: string; album: string; albumId?: string; trackNumber?: number; durationMs: number } }>,
  likedTracks: [] as Array<{ id: string; title: string; artist: string; artistId?: string; album: string; albumId?: string; trackNumber?: number; durationMs: number }>,
}));

const accountState = vi.hoisted(() => ({
  user: { id: 'ac-1', username: 'listener', role: 'listener' as const },
}));

const navigate = vi.hoisted(() => vi.fn());

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    to,
    ...rest
  }: { children?: ReactNode; params?: Record<string, unknown>; to?: string } & Record<string, unknown>) => {
    let href = to ?? '#test';
    for (const [key, value] of Object.entries(params ?? {})) {
      href = href.replace(`$${key}`, String(value));
    }
    return <a href={href} {...rest}>{children}</a>;
  },
  useNavigate: () => navigate,
}));

vi.mock('../player/controller', () => ({
  player: {
    playTrackList: vi.fn(),
    queueTrackNext: vi.fn(),
    queueTrackLast: vi.fn(),
    toggleShuffle: vi.fn(),
  },
}));

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    meQuery: () => ({
      queryKey: ['test', 'me'],
      queryFn: async () => accountState.user,
      staleTime: Infinity,
    }),
    searchQuery: (query: string) => ({
      queryKey: ['test', 'search', query],
      queryFn: async ({ queryKey }: { queryKey: ReadonlyArray<unknown> }) => {
        catalogFetches.count += 1;
        if (catalogFetches.fail) throw new Error('catalog down');
        const searched = String(queryKey[2]);
        const matchesFixtureSearch = searched.includes('evening');
        return {
          query: searched,
          limit: 20,
          tracks: matchesFixtureSearch
            ? fixtures.tracks
            : fixtures.tracks.filter((track) => track.title === searched && !personalState.retiredTracks.includes(track.id)),
          artists: matchesFixtureSearch ? fixtures.artists : [],
          albums: matchesFixtureSearch ? fixtures.albums : [],
        };
      },
      staleTime: Infinity,
    }),
    playlistListQuery: () => ({
      queryKey: ['test', 'playlists'],
      queryFn: async () => {
        if (catalogFetches.playlistFail) throw new Error('playlists down');
        return fixtures.playlists;
      },
      staleTime: Infinity,
    }),
    likedTracksQuery: () => ({
      queryKey: ['test', 'likes'],
      queryFn: async () => {
        if (personalState.likesFail) throw new Error('likes down');
        return personalState.likedTracks;
      },
      staleTime: Infinity,
    }),
    historyPagesQuery: () => ({
      queryKey: ['test', 'history', 'paged'],
      queryFn: async () => {
        if (personalState.historyFail) throw new Error('history down');
        return personalState.historyEvents;
      },
      initialPageParam: 0,
      getNextPageParam: () => undefined,
      staleTime: Infinity,
    }),
  };
});

const roots: Array<{ root: Root; container: HTMLElement; client: QueryClient }> = [];

async function renderPage(initialQuery = '', initialType: 'tracks' | 'albums' | 'artists' | 'playlists' | null = null): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container, client: queryClient });
  await renderOn(root, queryClient, initialQuery, initialType);
  return container;
}

async function renderOn(
  root: Root,
  queryClient: QueryClient,
  initialQuery: string,
  initialType: 'tracks' | 'albums' | 'artists' | 'playlists' | null,
): Promise<void> {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SearchPage initialQuery={initialQuery} initialType={initialType} />
      </QueryClientProvider>,
    );
  });
  // Mounted queries resolve through the batched notifications, so the page
  // needs a macrotask flush before the rows exist.
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

// Route-driven prop update on the same QueryClient, mirroring how the
// router re-renders SearchPage when the URL search changes.
async function switchProps(
  index: number,
  initialQuery: string,
  initialType: 'tracks' | 'albums' | 'artists' | 'playlists' | null,
): Promise<void> {
  const { root, client } = roots[index];
  await renderOn(root, client, initialQuery, initialType);
}

async function type(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('[data-testid="search-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(container: Element, selector: string): Promise<void> {
  const control = container.querySelector(selector);
  expect(control, `missing control ${selector}`).not.toBeNull();
  await act(async () => {
    control?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const recentEntries = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="recent-search-entry"]')].map((entry) => entry.textContent ?? '');

const filterChips = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="search-filters"] button')].map((chip) => ({
    label: chip.textContent ?? '',
    pressed: chip.getAttribute('aria-pressed') === 'true',
  }));

beforeEach(() => {
  navigate.mockClear();
  catalogFetches.count = 0;
  catalogFetches.fail = false;
  catalogFetches.playlistFail = false;
  personalState.historyFail = false;
  personalState.likesFail = false;
  personalState.retiredTracks = [];
  personalState.historyEvents = [];
  personalState.likedTracks = [];
  accountState.user = { id: 'ac-1', username: 'listener', role: 'listener' as const };
  clearRecentSearches();
  clearRecentSelections();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const { root, container } of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});

describe('search page', () => {
  it('renders the All view with catalog groups and owned playlist context', async () => {
    const container = await renderPage('evening');
    const rows = [...container.querySelectorAll('[data-testid="track-row"]')];
    expect(rows.length).toBe(2);
    expect(container.textContent).toContain('Café Lights');
    expect(container.textContent).toContain('Kesh Harbor');
    const playlistSection = container.querySelector('[data-testid="search-playlist-matches"]');
    expect(playlistSection?.textContent).toContain('Evening Drive');
    // The nested match names its parent chain so similarly named lists stay distinguishable.
    expect(playlistSection?.textContent).toContain('in Evening Mix');
    expect(recentEntries(container)).toEqual([]);
  });

  it('shows filter chips with the active one selected and navigates on switch', async () => {
    const container = await renderPage('evening');
    const chips = filterChips(container);
    expect(chips.map((chip) => chip.label)).toEqual(['All', 'Tracks', 'Albums', 'Artists', 'Playlists']);
    expect(chips[0].pressed).toBe(true);
    await click(container, '[data-testid="search-filter-tracks"]');
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/search', search: { q: 'evening', type: 'tracks' } }),
    );
  });

  it('keeps the request count stable across filter switches', async () => {
    await renderPage('evening');
    expect(catalogFetches.count).toBe(1);
    await switchProps(0, 'evening', 'tracks');
    await switchProps(0, 'evening', 'albums');
    await switchProps(0, 'evening', 'artists');
    await switchProps(0, 'evening', 'playlists');
    await switchProps(0, 'evening', null);
    expect(catalogFetches.count).toBe(1);
  });

  it('takes the field value from a new URL and cancels an older draft', async () => {
    const container = await renderPage('evening');
    await type(container, 'abandoned draft');
    await switchProps(0, 'evening drive', 'playlists');
    const field = container.querySelector<HTMLInputElement>('[data-testid="search-input"]');
    expect(field?.value).toBe('evening drive');
    expect(getRecentSearches('ac-1')).toEqual(['evening drive', 'evening']);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 320)));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('renders a single type view with rows or its empty state', async () => {
    const container = await renderPage('evening', 'tracks');
    expect(container.querySelectorAll('[data-testid="track-row"]').length).toBe(2);
    expect(container.querySelector('[data-testid="album-card"]')).toBeNull();
    const chips = filterChips(container);
    expect(chips[1].pressed).toBe(true);
    await switchProps(0, 'zzzznotfound', 'tracks');
    expect(container.querySelector('[data-testid="search-filters"]')?.textContent).toContain('Tracks');
    expect(container.textContent).toContain('No matches for zzzznotfound');
  });

  it('renders playlist-only matches in the playlists filter with empty catalog', async () => {
    // The catalog fixture always returns rows, so empty is covered above;
    // here the playlists filter shows owned matches on their own.
    const container = await renderPage('evening', 'playlists');
    expect(container.querySelector('[data-testid="search-playlist-matches"]')?.textContent).toContain('Evening Drive');
    expect(container.querySelectorAll('[data-testid="track-row"]').length).toBe(0);
  });

  it('keeps the playlists source usable while the catalog source fails', async () => {
    catalogFetches.fail = true;
    const container = await renderPage('evening');
    expect(container.querySelector('[data-testid="search-catalog-error"]')?.textContent).toContain('catalog down');
    expect(container.querySelector('[data-testid="search-playlist-matches"]')?.textContent).toContain('Evening Drive');
    expect(container.textContent).not.toContain('playlists down');
  });

  it('keeps the catalog source usable while the playlists source fails', async () => {
    catalogFetches.playlistFail = true;
    const container = await renderPage('evening');
    expect(container.querySelectorAll('[data-testid="track-row"]').length).toBe(2);
    expect(container.querySelector('[data-testid="search-playlists-error"]')?.textContent).toContain('playlists down');
  });

  it('records a committed search and hides recents while the field carries text', async () => {
    const container = await renderPage('evening');
    expect(getRecentSearches('ac-1')).toEqual(['evening']);
    await type(container, 'aurora');
    expect(getRecentSearches('ac-1')).toEqual(['evening']);
    // Clearing the field shows the recent list even before the debounced
    // navigation lands.
    await type(container, '');
    expect(container.querySelector('[data-testid="recent-searches"]')).not.toBeNull();
    expect(recentEntries(container)).toEqual(['evening']);
  });

  it('reopens, removes and clears recent searches', async () => {
    const container = await renderPage('aurora');
    await switchProps(0, 'evening', null);
    expect(getRecentSearches('ac-1')).toEqual(['evening', 'aurora']);
    await type(container, '');
    expect(recentEntries(container)).toEqual(['evening', 'aurora']);
    await click(container, '[data-testid="recent-search-remove"]');
    expect(recentEntries(container)).toEqual(['aurora']);
    await click(container, '[data-testid="recent-searches-clear"]');
    expect(container.querySelector('[data-testid="recent-searches"]')).toBeNull();
    expect(getRecentSearches('ac-1')).toEqual([]);
  });

  it('navigates when a recent entry opens', async () => {
    const container = await renderPage('aurora');
    await type(container, '');
    navigate.mockClear();
    await click(container, '[data-testid="recent-search-entry"]');
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/search', search: { q: 'aurora' } }),
    );
  });

  it('leaves the field unfocused on entry', async () => {
    const container = await renderPage('evening');
    const field = container.querySelector('[data-testid="search-input"]');
    expect(document.activeElement).not.toBe(field);
    expect(field?.hasAttribute('autofocus')).toBe(false);
  });

  it('shows the start page immediately when the field is cleared or only contains whitespace', async () => {
    const container = await renderPage('evening');
    expect(container.querySelector('[data-testid="search-filters"]')).not.toBeNull();
    await type(container, '   ');
    expect(container.querySelector('[data-testid="search-start"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="search-filters"]')).toBeNull();

    await type(container, '');
    expect(container.querySelector('[data-testid="search-start"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="search-filters"]')).toBeNull();
  });

  it('records a track selection only when the row title opens', async () => {
    const container = await renderPage('evening');
    await click(container, '[data-testid="track-row-title"]');
    expect(getRecentSelections('ac-1')).toEqual([
      { kind: 'track', id: 'tr-night', title: 'Nightdrive', artist: 'Kesh Harbor' },
    ]);
    // The results view never shows the start page sections mid-query.
    expect(container.querySelector('[data-testid="recent-selections"]')).toBeNull();
    // The artist reference inside the row is incidental activity.
    await click(container, '[data-testid="track-row"] a[href^="/artists/"]');
    expect(getRecentSelections('ac-1')).toHaveLength(1);
  });

  it('records album, artist and playlist selections from the result cards', async () => {
    const container = await renderPage('evening');
    await click(container, '[data-testid="album-card"] a');
    await click(container, '[data-testid="artist-card"]');
    await click(container, '[data-testid="search-playlist-matches"] a');
    const selections = getRecentSelections('ac-1');
    expect(selections).toEqual([
      { kind: 'playlist', id: 'pl-parent', title: 'Evening Mix', trackCount: 4 },
      { kind: 'artist', id: 'ar-k', title: 'Kesh Harbor' },
      { kind: 'album', id: 'al-1', title: 'Café Lights', artist: 'Kesh Harbor' },
    ]);
  });

  it('reopens and removes selections from the blank-field start page', async () => {
    const container = await renderPage('evening');
    await click(container, '[data-testid="track-row-title"]');
    await click(container, '[data-testid="album-card"] a');
    await switchProps(0, '', null);
    const section = container.querySelector('[data-testid="recent-selections"]');
    expect(section).not.toBeNull();
    const entries = [...(section?.querySelectorAll('[data-testid="recent-selection-entry"]') ?? [])];
    expect(entries.map((entry) => entry.getAttribute('href'))).toEqual(['/albums/al-1', '/tracks/tr-night']);
    await click(container, '[data-testid="recent-selection-remove"]');
    expect(getRecentSelections('ac-1')).toEqual([
      { kind: 'track', id: 'tr-night', title: 'Nightdrive', artist: 'Kesh Harbor' },
    ]);
    await click(container, '[data-testid="recent-selections-clear"]');
    expect(container.querySelector('[data-testid="recent-selections"]')).toBeNull();
    expect(getRecentSelections('ac-1')).toEqual([]);
  });

  it('renders recently played with distinct tracks and liked tracks from the account queries', async () => {
    personalState.historyEvents = [
      { occurrenceId: 'occ-1', occurredAt: '2026-01-01T00:00:00Z', listenedMs: 96000, track: fixtures.night },
      { occurrenceId: 'occ-2', occurredAt: '2026-01-01T01:00:00Z', listenedMs: 96000, track: fixtures.night },
      { occurrenceId: 'occ-3', occurredAt: '2026-01-01T02:00:00Z', listenedMs: 84000, track: fixtures.tide },
    ];
    personalState.likedTracks = [fixtures.tide];
    const container = await renderPage('');
    const played = container.querySelector('[data-testid="search-recently-played"]');
    expect(played?.querySelectorAll('[data-testid="track-row"]').length).toBe(2);
    const liked = container.querySelector('[data-testid="search-liked"]');
    expect(liked?.querySelectorAll('[data-testid="track-row"]').length).toBe(1);
    // The only catalog requests confirm the two distinct history tracks.
    expect(catalogFetches.count).toBe(2);
  });

  it('omits unavailable tracks from recently played', async () => {
    personalState.retiredTracks = [fixtures.night.id];
    personalState.historyEvents = [
      { occurrenceId: 'occ-1', occurredAt: '2026-01-01T01:00:00Z', listenedMs: 96000, track: fixtures.night },
      { occurrenceId: 'occ-2', occurredAt: '2026-01-01T00:00:00Z', listenedMs: 84000, track: fixtures.tide },
    ];
    const container = await renderPage('');
    const played = container.querySelector('[data-testid="search-recently-played"]');
    expect(played?.textContent).toContain(fixtures.tide.title);
    expect(played?.textContent).not.toContain(fixtures.night.title);
  });

  it('omits empty groups and shows the fresh-account hint only when nothing exists', async () => {
    const container = await renderPage('');
    expect(container.querySelector('[data-testid="recent-searches"]')).toBeNull();
    expect(container.querySelector('[data-testid="recent-selections"]')).toBeNull();
    expect(container.querySelector('[data-testid="search-recently-played"]')).toBeNull();
    expect(container.querySelector('[data-testid="search-liked"]')).toBeNull();
    expect(container.textContent).toContain('Search the catalog');
  });

  it('keeps recently played usable while the liked source fails', async () => {
    personalState.likesFail = true;
    personalState.historyEvents = [
      { occurrenceId: 'occ-1', occurredAt: '2026-01-01T00:00:00Z', listenedMs: 96000, track: fixtures.night },
    ];
    const container = await renderPage('');
    expect(container.querySelector('[data-testid="search-liked-error"]')?.textContent).toContain('likes down');
    expect(container.querySelector('[data-testid="search-recently-played"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="search-start"]')?.textContent).not.toContain('Search the catalog');
  });

  it('keeps liked tracks usable while the history source fails', async () => {
    personalState.historyFail = true;
    personalState.likedTracks = [fixtures.tide];
    const container = await renderPage('');
    expect(container.querySelector('[data-testid="search-history-error"]')?.textContent).toContain('history down');
    expect(container.querySelector('[data-testid="search-liked"]')).not.toBeNull();
  });

  it('hides recent queries and selections after an account switch', async () => {
    const container = await renderPage('evening');
    await click(container, '[data-testid="track-row-title"]');
    expect(getRecentSelections('ac-1')).toHaveLength(1);
    await switchProps(0, '', null);
    expect(container.querySelector('[data-testid="recent-selections"]')).not.toBeNull();
    accountState.user = { id: 'ac-2', username: 'second', role: 'listener' as const };
    const other = await renderPage('');
    expect(other.querySelector('[data-testid="recent-selections"]')).toBeNull();
    expect(other.querySelector('[data-testid="recent-searches"]')).toBeNull();
    // Entries stay bound to the first account until the lifecycle clears them.
    expect(getRecentSelections('ac-1')).toHaveLength(1);
  });
});

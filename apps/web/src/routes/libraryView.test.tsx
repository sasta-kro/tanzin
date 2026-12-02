// The Library playlist section display controls: grid and compact list,
// sibling sorting by name and last update, the sort sheet, and the
// device-local persistence of those choices. The finder, the tag filter
// and the default grid order must stay untouched by all of it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { PlaylistSummary } from '../api/client/types.gen';
import { LIBRARY_STORAGE_KEY } from '../library/viewPrefs';
import { LibraryPage } from './library';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Deliberately unordered in every dimension: names, update stamps and the
// nesting groups all start out of order, with duplicate names, an orphan
// whose parent left the list, and tags for the filter independence check.
const fixtures = vi.hoisted(() => {
  // The empty-library test flips this instead of re-mocking the module.
  const state = { emptyPlaylists: false };
  const playlists: PlaylistSummary[] = [
    { id: 'p-zulu', name: 'Zulu Mix', trackCount: 3, revision: 'r1', updatedAt: '2026-01-05T00:00:00Z', tags: ['focus'] },
    { id: 'p-alpha', name: 'alpha squad', trackCount: 5, revision: 'r1', updatedAt: '2026-03-02T00:00:00Z' },
    { id: 'p-chill1', name: 'Chill Mix', trackCount: 6, revision: 'r1', updatedAt: '2026-02-10T00:00:00Z', tags: ['chill'] },
    { id: 'p-work', name: 'Workout', trackCount: 9, revision: 'r1', updatedAt: '2026-01-20T00:00:00Z' },
    { id: 'p-warm', name: 'Warm', parentId: 'p-work', trackCount: 2, revision: 'r1', updatedAt: '2026-01-20T00:00:00Z' },
    { id: 'p-stretch', name: 'Stretch', parentId: 'p-work', trackCount: 4, revision: 'r1', updatedAt: '2026-02-01T00:00:00Z' },
    { id: 'p-deep', name: 'Deep Focus', trackCount: 5, revision: 'r1', updatedAt: '2026-01-10T00:00:00Z' },
    { id: 'p-late', name: 'Late Night', parentId: 'p-deep', trackCount: 2, revision: 'r1', updatedAt: '2026-01-10T00:00:00Z' },
    { id: 'p-orphan', name: 'Orphan Row', parentId: 'ghost', trackCount: 1, revision: 'r1', updatedAt: '2026-04-01T00:00:00Z' },
    { id: 'p-chill2', name: 'Chill Mix', trackCount: 7, revision: 'r1', updatedAt: '2026-03-30T00:00:00Z', tags: ['chill'] },
  ];
  const tagResult = {
    match: 'any' as const,
    tags: ['chill'],
    playlists: [playlists[2], playlists[9]],
    tracks: [],
    trackCount: 13,
    limit: 500,
    truncated: false,
  };
  return { state, playlists, tagResult };
});

const navigate = vi.hoisted(() => vi.fn());

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params, ...rest }: { children?: ReactNode; params?: { playlistId?: string } } & Record<string, unknown>) => (
    <a href={`#playlist-${params?.playlistId ?? 'test'}`} {...rest}>{children}</a>
  ),
  useNavigate: () => navigate,
}));

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  const emptyInfinite = () => ({
    queryKey: ['test', 'empty'],
    queryFn: async () => [] as unknown[],
    initialPageParam: 0,
    getNextPageParam: () => undefined,
    staleTime: Infinity,
  });
  return {
    ...actual,
    albumPagesQuery: emptyInfinite,
    artistPagesQuery: emptyInfinite,
    historyPagesQuery: emptyInfinite,
    likedTracksQuery: () => ({ queryKey: ['test', 'likes'], queryFn: async () => [], staleTime: Infinity }),
    meQuery: () => ({ queryKey: ['test', 'me'], queryFn: async () => null, staleTime: Infinity }),
    playlistListQuery: () => ({
      queryKey: ['test', 'playlists'],
      queryFn: async () => (fixtures.state.emptyPlaylists ? [] : fixtures.playlists),
      staleTime: Infinity,
    }),
    playlistTagFilterQuery: () => ({
      queryKey: ['test', 'tag-filter'],
      queryFn: async () => fixtures.tagResult,
      staleTime: Infinity,
    }),
  };
});

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function renderPage(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <LibraryPage />
      </QueryClientProvider>,
    );
  });
  // The mounted queries resolve through the library's batched notifications,
  // so the page needs a macrotask flush before the section exists.
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return container;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(node: Element | null): Promise<void> {
  expect(node, 'missing control to click').not.toBeNull();
  await act(async () => {
    node?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
  });
}

async function clickTestid(container: HTMLElement, testid: string): Promise<void> {
  await click(container.querySelector(`[data-testid="${testid}"]`) ?? document.querySelector(`[data-testid="${testid}"]`));
}

async function typeIntoFinder(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('[data-testid="playlist-finder-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
  });
}

// The grid cards and the list rows both carry the playlist id, so one
// reader covers the sibling order of either display mode.
const renderedIds = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-testid="playlist-card"], [data-testid="playlist-list-row"]')]
    .map((node) => node.getAttribute('data-playlist-id') ?? '');

const nestedIds = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-testid="playlist-children"] a')].map((node) => node.getAttribute('href') ?? '');

beforeEach(() => {
  navigate.mockClear();
  window.localStorage.clear();
});

afterEach(() => {
  // The sort sheet portals to document.body; sweep it before unmounting.
  for (const sheet of [...document.querySelectorAll('[data-testid="playlist-sort-backdrop"]')]) {
    sheet.remove();
  }
  vi.restoreAllMocks();
  for (const { root, container } of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  window.localStorage.clear();
});

describe('library playlist display controls', () => {
  it('keeps the grid and the reported order for a clean device', async () => {
    const container = await renderPage();
    expect(container.querySelector('[data-testid="playlist-grid"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="playlist-list"]')).toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-zulu', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-orphan', 'p-chill2',
    ]);
    expect(nestedIds(container)).toEqual(['#playlist-p-warm', '#playlist-p-stretch', '#playlist-p-late']);
    expect(document.querySelector('[data-testid="library-sort-trigger"]')?.getAttribute('aria-label')).toBe('Sort playlists');
    expect(document.querySelector('[data-testid="library-sort-trigger"]')?.textContent).toContain('Default order');
    expect(document.querySelector('[data-testid="library-view-grid"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="library-view-list"]')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('switches to the compact list and back without changing the order', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-view-list');
    expect(container.querySelector('[data-testid="playlist-list"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="playlist-grid"]')).toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-zulu', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-orphan', 'p-chill2',
    ]);
    expect(document.querySelector('[data-testid="library-view-list"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="playlist-list-row"]')?.textContent).toContain('Updated');
    await clickTestid(container, 'library-view-grid');
    expect(container.querySelector('[data-testid="playlist-grid"]')).not.toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-zulu', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-orphan', 'p-chill2',
    ]);
  });

  it('sorts siblings by name through the sheet and marks the chosen option', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-sort-trigger');
    const sheet = document.querySelector('[data-testid="playlist-sort-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('Sort by');
    expect(document.querySelector('[data-testid="library-sort-option-default"]')?.getAttribute('aria-current')).toBe('true');
    await clickTestid(container, 'library-sort-option-name');
    expect(document.querySelector('[data-testid="playlist-sort-sheet"]')).toBeNull();
    expect(document.querySelector('[data-testid="library-sort-trigger"]')?.textContent).toContain('Name');
    expect(renderedIds(container)).toEqual([
      'p-alpha', 'p-chill1', 'p-chill2', 'p-deep', 'p-orphan', 'p-work', 'p-zulu',
    ]);
    // Deep Focus now precedes Workout, so its nested row reads first; the
    // Workout children carry their own name order.
    expect(nestedIds(container)).toEqual(['#playlist-p-late', '#playlist-p-stretch', '#playlist-p-warm']);
  });

  it('sorts siblings by last update with the newest first', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-sort-trigger');
    await clickTestid(container, 'library-sort-option-updatedAt');
    expect(renderedIds(container)).toEqual([
      'p-orphan', 'p-chill2', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-zulu',
    ]);
    expect(nestedIds(container)).toEqual(['#playlist-p-stretch', '#playlist-p-warm', '#playlist-p-late']);
  });

  it('closes the sheet through cancel and Escape without changing anything', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-sort-trigger');
    await clickTestid(container, 'playlist-sort-cancel');
    expect(document.querySelector('[data-testid="playlist-sort-sheet"]')).toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-zulu', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-orphan', 'p-chill2',
    ]);
    expect(document.activeElement?.getAttribute('data-testid')).toBe('library-sort-trigger');
    await clickTestid(container, 'library-sort-trigger');
    await act(async () => {
      document.querySelector('[data-testid="playlist-sort-sheet"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flush();
    });
    expect(document.querySelector('[data-testid="playlist-sort-sheet"]')).toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-zulu', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-orphan', 'p-chill2',
    ]);
  });

  it('persists an explicit choice and restores it on the next mount', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-view-list');
    await clickTestid(container, 'library-sort-trigger');
    await clickTestid(container, 'library-sort-option-name');
    expect(JSON.parse(window.localStorage.getItem(LIBRARY_STORAGE_KEY) ?? '')).toEqual({
      version: 1,
      viewMode: 'list',
      sortMode: 'name',
    });
    act(() => {
      roots[0]?.root.unmount();
    });
    roots.splice(0);
    container.remove();
    const next = await renderPage();
    expect(next.querySelector('[data-testid="playlist-list"]')).not.toBeNull();
    expect(renderedIds(next)).toEqual([
      'p-alpha', 'p-chill1', 'p-chill2', 'p-deep', 'p-orphan', 'p-work', 'p-zulu',
    ]);
    expect(document.querySelector('[data-testid="library-sort-trigger"]')?.textContent).toContain('Name');
  });

  it('never writes storage until a control is used', async () => {
    await renderPage();
    expect(window.localStorage.getItem(LIBRARY_STORAGE_KEY)).toBeNull();
  });

  it('falls back to the clean defaults when stored state is unusable', async () => {
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, 'not json');
    const container = await renderPage();
    expect(container.querySelector('[data-testid="playlist-grid"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="library-sort-trigger"]')?.textContent).toContain('Default order');
    expect(renderedIds(container)[0]).toBe('p-zulu');
  });

  it('keeps the finder working in list mode and restores the sorted list on clear', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-view-list');
    await clickTestid(container, 'library-sort-trigger');
    await clickTestid(container, 'library-sort-option-name');
    await typeIntoFinder(container, 'chill');
    expect(container.querySelector('[data-testid="playlist-list"]')).toBeNull();
    const results = [...container.querySelectorAll('[data-testid="playlist-finder-results"] a')];
    expect(results.map((node) => node.getAttribute('href'))).toEqual(['#playlist-p-chill1', '#playlist-p-chill2']);
    await act(async () => {
      (container.querySelector('[data-testid="playlist-finder-input"]') as HTMLInputElement)
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await flush();
    });
    expect(navigate).toHaveBeenCalledWith({
      to: '/playlists/$playlistId',
      params: { playlistId: 'p-chill1' },
    });
    await clickTestid(container, 'playlist-finder-clear');
    expect(container.querySelector('[data-testid="playlist-list"]')).not.toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-alpha', 'p-chill1', 'p-chill2', 'p-deep', 'p-orphan', 'p-work', 'p-zulu',
    ]);
  });

  it('keeps the tag filter independent from the display mode and sort', async () => {
    const container = await renderPage();
    await clickTestid(container, 'library-view-list');
    await clickTestid(container, 'library-sort-trigger');
    await clickTestid(container, 'library-sort-option-updatedAt');
    await clickTestid(container, 'tag-filter-choice-chill');
    // The combined-selection query resolves through its own fetch cycle.
    for (let step = 0; step < 5; step += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    }
    expect(container.querySelector('[data-testid="tag-filter-result"]')).not.toBeNull();
    expect(renderedIds(container)).toEqual([
      'p-orphan', 'p-chill2', 'p-alpha', 'p-chill1', 'p-work', 'p-deep', 'p-zulu',
    ]);
    expect(container.querySelector('[data-testid="playlist-list"]')).not.toBeNull();
  });

  it('hides the controls while the section has no playlists', async () => {
    fixtures.state.emptyPlaylists = true;
    try {
      const container = await renderPage();
      expect(container.querySelector('[data-testid="playlist-view-controls"]')).toBeNull();
      expect(container.textContent).toContain('No playlists yet');
    } finally {
      fixtures.state.emptyPlaylists = false;
    }
  });
});

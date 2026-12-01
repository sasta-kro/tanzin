// The Library playlist finder: a local name search over the account's
// playlist list. Text in the field swaps the hierarchy for compact
// matching rows that carry parent context, while a blank or whitespace-only
// field restores the plain hierarchy. Enter opens the first match, Escape
// and the clear button empty the field again, and duplicate names stay
// separate rows that navigate to their own playlist.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { PlaylistSummary } from '../api/client/types.gen';
import { LibraryPage } from './library';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures = vi.hoisted(() => {
  const playlists: PlaylistSummary[] = [
    { id: 'p-drive', name: 'Evening Drive', trackCount: 4, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-chill-root', name: 'Chill Mix', trackCount: 6, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-workout', name: 'Workout', trackCount: 9, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-chill-nested', name: 'Chill Mix', parentId: 'p-workout', trackCount: 3, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-deep', name: 'Deep Focus', trackCount: 5, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'p-late', name: 'Late Night', parentId: 'p-deep', trackCount: 2, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  return { playlists };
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
      queryFn: async () => fixtures.playlists,
      staleTime: Infinity,
    }),
    playlistTagFilterQuery: () => ({
      queryKey: ['test', 'tag-filter'],
      queryFn: async () => null,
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
  // so the page needs a macrotask flush before the finder exists.
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return container;
}

async function type(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('[data-testid="playlist-finder-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function keyPress(container: HTMLElement, key: string): Promise<void> {
  const input = container.querySelector('[data-testid="playlist-finder-input"]');
  await act(async () => {
    input?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(container: HTMLElement, testid: string): Promise<void> {
  const button = container.querySelector(`[data-testid="${testid}"]`);
  expect(button, `missing control ${testid}`).not.toBeNull();
  await act(async () => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const resultLinks = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="playlist-finder-results"] a')];

beforeEach(() => {
  navigate.mockClear();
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

describe('library playlist finder', () => {
  it('shows the plain hierarchy until the query carries text', async () => {
    const container = await renderPage();
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(4);
    expect(container.querySelector('[data-testid="playlist-finder-input"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="playlist-finder-results"]')).toBeNull();
    expect(container.querySelector('[data-testid="playlist-finder-empty"]')).toBeNull();
  });

  it('matches partial names case-insensitively and swaps the hierarchy for compact results', async () => {
    const container = await renderPage();
    await type(container, 'cHiLl');
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(0);
    expect(resultLinks(container).length).toBe(2);
  });

  it('ignores surrounding whitespace on a productive query', async () => {
    const container = await renderPage();
    await type(container, '  late  ');
    expect(resultLinks(container).map((link) => link.getAttribute('href'))).toEqual(['#playlist-p-late']);
  });

  it('restores the hierarchy for a whitespace-only query', async () => {
    const container = await renderPage();
    await type(container, '   ');
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(4);
    expect(container.querySelector('[data-testid="playlist-finder-results"]')).toBeNull();
    expect(container.querySelector('[data-testid="playlist-finder-empty"]')).toBeNull();
  });

  it('names the parent chain for nested matches', async () => {
    const container = await renderPage();
    await type(container, 'late');
    const row = resultLinks(container)[0];
    expect(row.textContent).toContain('in Deep Focus');
    expect(row.getAttribute('href')).toBe('#playlist-p-late');
  });

  it('keeps duplicate names as separate rows that navigate to their own playlists', async () => {
    const container = await renderPage();
    await type(container, 'chill mix');
    const hrefs = resultLinks(container).map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual(['#playlist-p-chill-root', '#playlist-p-chill-nested']);
    const nestedRow = resultLinks(container)[1];
    expect(nestedRow.textContent).toContain('in Workout');
    const rootRow = resultLinks(container)[0];
    expect(rootRow.textContent).not.toContain('in Workout');
  });

  it('reports localized empty feedback when nothing matches', async () => {
    const container = await renderPage();
    await type(container, 'zzz');
    const empty = container.querySelector('[data-testid="playlist-finder-empty"]');
    expect(empty?.textContent).toContain('No playlists match zzz');
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(0);
  });

  it('clears through the button, restores the hierarchy and keeps focus in the field', async () => {
    const container = await renderPage();
    await type(container, 'chill');
    await click(container, 'playlist-finder-clear');
    const input = container.querySelector('[data-testid="playlist-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(4);
    expect(container.querySelector('[data-testid="playlist-finder-results"]')).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('clears through the Escape key', async () => {
    const container = await renderPage();
    await type(container, 'chill');
    await keyPress(container, 'Escape');
    const input = container.querySelector('[data-testid="playlist-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(container.querySelectorAll('[data-testid="playlist-card"]').length).toBe(4);
  });

  it('opens the first match from the keyboard', async () => {
    const container = await renderPage();
    await type(container, 'chill');
    await keyPress(container, 'Enter');
    expect(navigate).toHaveBeenCalledWith({
      to: '/playlists/$playlistId',
      params: { playlistId: 'p-chill-root' },
    });
  });
});

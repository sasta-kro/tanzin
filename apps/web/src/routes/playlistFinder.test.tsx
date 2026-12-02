// The playlist track finder: a local search over the loaded entries.
// Filtering keeps each match's original position visible and playable,
// hides the reorder controls until the field is cleared, and keeps remove,
// row playback and the header controls anchored to the full list.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { player } from '../player/controller';
import type { PlaylistDetail } from '../api/client/types.gen';
import { PlaylistPage } from './playlist';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures = vi.hoisted(() => {
  const night = { id: 'tr-night', title: 'Nightdrive', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Café Lights', albumId: 'al-1', trackNumber: 2, durationMs: 96000 };
  const tide = { id: 'tr-tide', title: 'Low Tide', artist: 'Marea', artistId: 'ar-m', album: 'Saltwater', albumId: 'al-2', trackNumber: 1, durationMs: 84000 };
  const room = { id: 'tr-room', title: 'Quiet Room', artist: 'Élodie', artistId: 'ar-e', album: 'Morning Floor', albumId: 'al-3', trackNumber: 4, durationMs: 78000 };
  const rain = { id: 'tr-rain', title: 'Rain Diary', artist: 'Jun Maeda', album: 'Paper Cities', albumId: 'al-4', trackNumber: 3, durationMs: 102000 };
  const detail: PlaylistDetail = {
    id: 'pl-1',
    name: 'Finder Mix',
    trackCount: 6,
    revision: 'r7',
    updatedAt: '2026-01-01T00:00:00Z',
    tracks: [night, tide, night, room, rain, tide],
  };
  const other: PlaylistDetail = {
    id: 'pl-2',
    name: 'Other Mix',
    trackCount: 1,
    revision: 'r1',
    updatedAt: '2026-01-01T00:00:00Z',
    tracks: [room],
  };
  return { detail, other };
});

const editsStub = vi.hoisted(() => {
  const mutation = () => ({ isPending: false, mutateAsync: vi.fn() });
  return { rename: mutation(), setTracks: mutation(), remove: mutation(), organization: mutation() };
});

const navigate = vi.hoisted(() => vi.fn());

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    to,
    ...rest
  }: { children?: ReactNode; params?: Record<string, unknown>; to?: string } & Record<string, unknown>) => (
    <a href={to ?? '#test'} {...rest}>{children}</a>
  ),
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

vi.mock('../library/playback', () => ({
  playSelectionShuffled: vi.fn(),
}));

vi.mock('../library/playlists', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../library/playlists')>();
  return {
    ...actual,
    usePlaylistEdits: () => ({ rename: editsStub.rename, setTracks: editsStub.setTracks, remove: editsStub.remove }),
    usePlaylistOrganization: () => editsStub.organization,
  };
});

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    playlistDetailQuery: (playlistId: string) => ({
      queryKey: ['test', 'playlist', playlistId],
      queryFn: async () => (playlistId === 'pl-1' ? fixtures.detail : fixtures.other),
      staleTime: Infinity,
    }),
    playlistListQuery: () => ({
      queryKey: ['test', 'playlists'],
      queryFn: async () => [
        { id: 'pl-1', name: 'Finder Mix', trackCount: 6, revision: 'r7', updatedAt: '2026-01-01T00:00:00Z' },
      ],
      staleTime: Infinity,
    }),
  };
});

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function renderPage(playlistId = 'pl-1', renderKey = 0): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PlaylistPage key={renderKey} playlistId={playlistId} />
      </QueryClientProvider>,
    );
  });
  // The mounted queries resolve through the library's batched notifications,
  // so the page needs a macrotask flush before the rows exist.
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return container;
}

async function switchPlaylist(playlistId: string): Promise<void> {
  const { root } = roots[roots.length - 1];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PlaylistPage playlistId={playlistId} />
      </QueryClientProvider>,
    );
  });
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

async function type(container: HTMLElement, value: string): Promise<void> {
  const input = container.querySelector('[data-testid="playlist-track-finder-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function keyPress(container: HTMLElement, key: string, composing = false): Promise<void> {
  const input = container.querySelector('[data-testid="playlist-track-finder-input"]');
  await act(async () => {
    input?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing: composing }));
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

const rows = (container: HTMLElement) => [...container.querySelectorAll('[data-testid="track-row"]')];
const rowPosition = (row: Element) => row.querySelector('.timecode')?.textContent ?? '';
const playCalls = () => vi.mocked(player.playTrackList).mock.calls;

beforeEach(() => {
  navigate.mockClear();
  vi.mocked(player.playTrackList).mockClear();
  for (const mutation of [editsStub.rename, editsStub.setTracks, editsStub.remove, editsStub.organization]) {
    mutation.mutateAsync.mockReset();
    mutation.mutateAsync.mockResolvedValue({ ok: true, detail: fixtures.detail });
  }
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

describe('playlist track finder', () => {
  it('renders the full list with playlist positions until the query carries text', async () => {
    const container = await renderPage();
    expect(rows(container)).toHaveLength(6);
    expect(rowPosition(rows(container)[0])).toBe('1');
    expect(rowPosition(rows(container)[2])).toBe('3');
    expect(container.querySelector('[data-testid="playlist-track-finder-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="playlist-track-finder-empty"]')).toBeNull();
  });

  it('filters to both duplicate occurrences and keeps their original positions', async () => {
    const container = await renderPage();
    await type(container, '  NIGHTdrive ');
    const visible = rows(container);
    expect(visible).toHaveLength(2);
    expect(visible.map((row) => rowPosition(row))).toEqual(['1', '3']);
    expect(container.querySelector('[data-testid="playlist-track-finder-status"]')?.textContent).toContain(
      'Showing 2 of 6 tracks',
    );
  });

  it('keeps row playback on the full playlist at the played occurrence', async () => {
    const container = await renderPage();
    await type(container, 'night');
    const second = rows(container)[1];
    await click(second, '[aria-label="Play Nightdrive"]');
    expect(playCalls()).toHaveLength(1);
    const [metas, startIndex] = playCalls()[0];
    expect(startIndex).toBe(2);
    expect(metas).toHaveLength(6);
    expect(metas.map((meta: { id: string }) => meta.id)).toEqual([
      'tr-night',
      'tr-tide',
      'tr-night',
      'tr-room',
      'tr-rain',
      'tr-tide',
    ]);
  });

  it('keeps the header play and shuffle on the full playlist while filtered', async () => {
    const container = await renderPage();
    await type(container, 'night');
    await click(container, '[data-testid="play-playlist"]');
    expect(playCalls()[0][1]).toBe(0);
    expect(playCalls()[0][0]).toHaveLength(6);
    const { playSelectionShuffled } = await import('../library/playback');
    await click(container, '[data-testid="shuffle-playlist"]');
    expect(vi.mocked(playSelectionShuffled).mock.calls[0][0]).toHaveLength(6);
  });

  it('removes the correct occurrence while filtered', async () => {
    const container = await renderPage();
    await type(container, 'night');
    const second = rows(container)[1];
    await click(second, '[data-testid="playlist-remove"]');
    expect(editsStub.setTracks.mutateAsync).toHaveBeenCalledWith({
      trackIds: ['tr-night', 'tr-tide', 'tr-room', 'tr-rain', 'tr-tide'],
      revision: 'r7',
    });
  });

  it('hides reorder controls while filtering and restores them on clear', async () => {
    const container = await renderPage();
    expect(rows(container)[0].querySelector('[data-testid="playlist-move-up"]')).not.toBeNull();
    await type(container, 'night');
    expect(container.querySelector('[data-testid="playlist-move-up"]')).toBeNull();
    expect(container.querySelector('[data-testid="playlist-move-down"]')).toBeNull();
    await click(container, '[data-testid="playlist-track-finder-clear"]');
    const input = container.querySelector('[data-testid="playlist-track-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(rows(container)).toHaveLength(6);
    expect(container.querySelector('[data-testid="playlist-track-finder-status"]')).toBeNull();
    expect(rows(container)[0].querySelector('[data-testid="playlist-move-up"]')).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('reports a localized no-match state without rows', async () => {
    const container = await renderPage();
    await type(container, 'zzz');
    expect(rows(container)).toHaveLength(0);
    const empty = container.querySelector('[data-testid="playlist-track-finder-empty"]');
    expect(empty?.textContent).toContain('No tracks match zzz');
    expect(empty?.textContent).toContain('titles, artists and albums');
  });

  it('clears through Escape unless text composition is active', async () => {
    const container = await renderPage();
    await type(container, 'night');
    await keyPress(container, 'Escape', true);
    let input = container.querySelector('[data-testid="playlist-track-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('night');
    await keyPress(container, 'Escape');
    input = container.querySelector('[data-testid="playlist-track-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(rows(container)).toHaveLength(6);
  });

  it('resets the field when the playlist route id changes', async () => {
    await renderPage('pl-1');
    const { container } = roots[roots.length - 1];
    await type(container, 'night');
    expect(rows(container)).toHaveLength(2);
    await switchPlaylist('pl-2');
    const input = container.querySelector('[data-testid="playlist-track-finder-input"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(rows(container)).toHaveLength(1);
  });
});


// Hero selection playback on the album and liked views: Shuffle routes
// through the shared selection helper so it always picks a random start
// with shuffle on, even when a previous queue left shuffle enabled, while
// plain Play keeps the stored shuffle preference and starts at the first
// entry. Duplicate tracks stay distinct queue rows.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { trackFromApi } from '../player/queue';
import type { Track } from '../api/client/types.gen';
import { AlbumPage } from './album';
import { LikedPage } from './liked';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures = vi.hoisted(() => {
  // The third entry repeats the second: a selection keeps both rows.
  const tracks = [
    { id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 1, durationMs: 72000 },
    { id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 2, durationMs: 81000 },
    { id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 2, durationMs: 81000 },
  ] as Track[];
  return {
    tracks,
    albumDetail: {
      id: 'al-a',
      name: 'Tideglass',
      artist: 'Kesh Harbor',
      artistId: 'ar-k',
      tracks,
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="#test">{children}</a>,
}));

vi.mock('../player/controller', () => ({
  player: {
    playTrackList: vi.fn(),
    toggleShuffle: vi.fn(),
    queueTrackNext: vi.fn(),
    queueTrackLast: vi.fn(),
  },
}));

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    albumDetailQuery: (albumId: string) => ({
      queryKey: ['test', 'album', albumId],
      queryFn: async () => fixtures.albumDetail,
      staleTime: Infinity,
    }),
    likedTracksQuery: () => ({
      queryKey: ['test', 'likes'],
      queryFn: async () => fixtures.tracks,
      staleTime: Infinity,
    }),
  };
});

const metas = fixtures.tracks.map(trackFromApi);
const roots: Array<{ root: Root; container: HTMLElement }> = [];

function setShuffle(shuffle: boolean): void {
  playerStore.setState({
    queue: { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle },
  });
}

async function renderPage(node: ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  // The mounted queries resolve through the library's batched notifications,
  // so the hero needs a macrotask flush before the controls exist.
  for (let step = 0; step < 5; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return container;
}

function click(container: HTMLElement, testid: string): void {
  const button = container.querySelector(`[data-testid="${testid}"]`);
  expect(button, `missing control ${testid}`).not.toBeNull();
  act(() => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const playCalls = () => vi.mocked(player.playTrackList).mock.calls;
const toggleCalls = () => vi.mocked(player.toggleShuffle).mock.calls;

beforeEach(() => {
  vi.mocked(player.playTrackList).mockClear();
  vi.mocked(player.toggleShuffle).mockClear();
  setShuffle(false);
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

describe('album hero selection playback', () => {
  it('shuffles from a random start and keeps shuffle on when it was already on', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    setShuffle(true);
    const container = await renderPage(<AlbumPage albumId="al-a" />);
    click(container, 'shuffle-album');
    expect(playCalls()).toEqual([[metas, 2]]);
    expect(toggleCalls()).toEqual([]);
  });

  it('turns shuffle on after a random start when it was off', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const container = await renderPage(<AlbumPage albumId="al-a" />);
    click(container, 'shuffle-album');
    expect(playCalls()).toEqual([[metas, 1]]);
    expect(toggleCalls()).toEqual([[]]);
    const playOrder = vi.mocked(player.playTrackList).mock.invocationCallOrder[0];
    const toggleOrder = vi.mocked(player.toggleShuffle).mock.invocationCallOrder[0];
    expect(playOrder).toBeLessThan(toggleOrder);
  });

  it('plays in order from the first entry without touching the stored shuffle preference', async () => {
    setShuffle(true);
    const container = await renderPage(<AlbumPage albumId="al-a" />);
    click(container, 'play-album');
    expect(playCalls()).toEqual([[metas, 0]]);
    expect(toggleCalls()).toEqual([]);
  });
});

describe('liked hero selection playback', () => {
  it('shuffles from a random start and keeps shuffle on when it was already on', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    setShuffle(true);
    const container = await renderPage(<LikedPage />);
    click(container, 'shuffle-liked');
    expect(playCalls()).toEqual([[metas, 2]]);
    expect(toggleCalls()).toEqual([]);
  });

  it('turns shuffle on after a random start and keeps duplicate rows distinct', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.34);
    const container = await renderPage(<LikedPage />);
    click(container, 'shuffle-liked');
    expect(playCalls()).toEqual([[metas, 1]]);
    expect(playCalls()[0][0].map((meta) => meta.id)).toEqual(['tr-a', 'tr-b', 'tr-b']);
    expect(toggleCalls()).toEqual([[]]);
  });

  it('plays in order from the first entry without touching the stored shuffle preference', async () => {
    setShuffle(true);
    const container = await renderPage(<LikedPage />);
    click(container, 'play-liked');
    expect(playCalls()).toEqual([[metas, 0]]);
    expect(toggleCalls()).toEqual([]);
  });
});

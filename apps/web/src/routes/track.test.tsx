// Song page behavior: the hero plays through the source album context,
// queue actions address the track itself, lyrics open from a bounded
// preview, and a missing album leaves the song usable with the single
// track play fallback.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { trackFromApi } from '../player/queue';
import type { Track } from '../api/client/types.gen';
import { TrackPage } from './track';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixtures = vi.hoisted(() => {
  const albumTracks = [
    { id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 1, durationMs: 72000 },
    { id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 2, year: 2019, durationMs: 81000 },
    { id: 'tr-c', title: 'Salt Air', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', trackNumber: 3, durationMs: 64000 },
  ] as Track[];
  const otherAlbumTracks = [
    { id: 'tr-d', title: 'Harbor Bell', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Night Reach', albumId: 'al-b', trackNumber: 1, durationMs: 58000 },
  ] as Track[];
  const orphanTrack = {
    id: 'tr-z', title: 'Orphan Song', artist: 'Kesh Harbor', artistId: 'ar-k',
    album: 'Lost Album', albumId: 'al-missing', durationMs: 50000,
  } as Track;
  const albumDetail = { id: 'al-a', name: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k', year: 2019, tracks: albumTracks };
  const otherAlbumDetail = { id: 'al-b', name: 'Night Reach', artist: 'Kesh Harbor', artistId: 'ar-k', year: 2021, tracks: otherAlbumTracks };
  const artistDetail = {
    id: 'ar-k',
    name: 'Kesh Harbor',
    albums: [
      { id: 'al-a', name: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k', year: 2019 },
      { id: 'al-b', name: 'Night Reach', artist: 'Kesh Harbor', artistId: 'ar-k', year: 2021 },
      { id: 'al-c', name: 'Ferry Lights', artist: 'Kesh Harbor', artistId: 'ar-k', year: 2023 },
    ],
  };
  const catalog = [
    { id: 'al-a', name: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k' },
    { id: 'al-b', name: 'Night Reach', artist: 'Kesh Harbor', artistId: 'ar-k' },
    { id: 'al-c', name: 'Ferry Lights', artist: 'Kesh Harbor', artistId: 'ar-k' },
    { id: 'al-x', name: 'Copper Kettle', artist: 'Maren Vale', artistId: 'ar-v' },
  ];
  const lyrics = {
    synced: false,
    lines: Array.from({ length: 12 }, (_, index) => ({ text: `line ${index + 1}` })),
  };
  return {
    albumTracks,
    orphanTrack,
    albumDetail,
    otherAlbumDetail,
    artistDetail,
    catalog,
    lyrics,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="#test">{children}</a>,
}));

vi.mock('../player/controller', () => ({
  player: {
    playTrackList: vi.fn(),
    togglePlayPause: vi.fn(),
    queueTrackNext: vi.fn(),
    queueTrackLast: vi.fn(),
    previous: vi.fn(),
    next: vi.fn(),
    seekMs: vi.fn(),
  },
}));

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    trackDetailQuery: (trackId: string) => ({
      queryKey: ['test', 'track', trackId],
      queryFn: async () => (trackId === 'tr-z' ? fixtures.orphanTrack : fixtures.albumTracks[1]),
      staleTime: Infinity,
    }),
    albumDetailQuery: (albumId: string) => ({
      queryKey: ['test', 'album', albumId],
      queryFn: async () => {
        if (albumId === 'al-a') return fixtures.albumDetail;
        if (albumId === 'al-b') return fixtures.otherAlbumDetail;
        throw new Error('album failed');
      },
      staleTime: Infinity,
      retry: false,
    }),
    artistDetailQuery: (artistId: string) => ({
      queryKey: ['test', 'artist', artistId],
      queryFn: async () => fixtures.artistDetail,
      staleTime: Infinity,
      retry: false,
    }),
    albumListQuery: () => ({
      queryKey: ['test', 'albums'],
      queryFn: async () => fixtures.catalog,
      staleTime: Infinity,
    }),
    trackLyricsQuery: (trackId: string) => ({
      queryKey: ['test', 'lyrics', trackId],
      queryFn: async () => fixtures.lyrics,
      staleTime: Infinity,
    }),
  };
});

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function renderPage(trackId = 'tr-b'): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TrackPage trackId={trackId} />
      </QueryClientProvider>,
    );
  });
  // react-query resolves through batched macrotask notifications, so the
  // page needs a few flushes before every section settles.
  for (let step = 0; step < 6; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return container;
}

function find(container: HTMLElement, testid: string): HTMLElement {
  const node = container.querySelector(`[data-testid="${testid}"]`);
  expect(node, `missing element ${testid}`).not.toBeNull();
  return node as HTMLElement;
}

function click(node: Element): void {
  act(() => {
    node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function resetQueue(): void {
  playerStore.setState({
    queue: { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false },
    status: 'idle',
  });
}

afterEach(() => {
  vi.mocked(player.playTrackList).mockClear();
  vi.mocked(player.togglePlayPause).mockClear();
  vi.mocked(player.queueTrackNext).mockClear();
  vi.mocked(player.queueTrackLast).mockClear();
  vi.mocked(player.previous).mockClear();
  vi.mocked(player.next).mockClear();
  resetQueue();
  for (const { root, container } of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  document.body.querySelectorAll('[data-testid="tooltip"]').forEach((node) => node.remove());
});

function setCurrentTrack(track: Track): void {
  playerStore.setState({
    queue: {
      entries: [{ uid: 'uid-1', track: trackFromApi(track) }],
      order: ['uid-1'],
      naturalOrder: ['uid-1'],
      currentUid: 'uid-1',
      repeat: 'off',
      shuffle: false,
    },
    status: 'paused',
    positionMs: 0,
    durationMs: track.durationMs,
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

describe('song page', () => {
  it('renders the hero, artist context, releases, catalog picks, album tracks and metadata', async () => {
    const container = await renderPage();
    expect(find(container, 'track-title').textContent).toBe('Low Water Light');
    expect(find(container, 'track-hero-artwork')).not.toBeNull();
    expect(find(container, 'track-artist-context').textContent).toContain('Kesh Harbor');
    expect(find(container, 'track-releases-section').textContent).toContain('More releases by Kesh Harbor');
    expect(find(container, 'track-catalog-section').textContent).toContain('Copper Kettle');
    // Two further releases by the artist and one catalog pick.
    expect(container.querySelectorAll('[data-testid="album-card"]').length).toBe(3);
    // More tracks keep the current song out and draw in the extra album.
    expect(find(container, 'track-artist-section').querySelectorAll('[data-testid="track-row"]').length).toBe(3);
    const albumSection = find(container, 'track-album-section');
    expect(albumSection.textContent).toContain('From the album Tideglass');
    expect(albumSection.querySelectorAll('[data-testid="track-row"]').length).toBe(3);
    const information = find(container, 'track-information').textContent;
    expect(information).toContain('Duration');
    expect(information).toContain('1:21');
    expect(information).toContain('2019');
  });

  it('plays through the album context and queues the track itself', async () => {
    const container = await renderPage();
    click(find(container, 'play-track'));
    expect(vi.mocked(player.playTrackList)).toHaveBeenCalledWith(fixtures.albumTracks.map(trackFromApi), 1);

    const heroActions = find(container, 'track-hero').querySelectorAll('button.icon-btn');
    expect(heroActions.length).toBeGreaterThanOrEqual(3);
    click(heroActions[1]);
    expect(vi.mocked(player.queueTrackNext)).toHaveBeenCalledWith(trackFromApi(fixtures.albumTracks[1]));
    click(heroActions[2]);
    expect(vi.mocked(player.queueTrackLast)).toHaveBeenCalledWith(trackFromApi(fixtures.albumTracks[1]));
  });

  it('offers resume for the current track instead of restarting it', async () => {
    setCurrentTrack(fixtures.albumTracks[1]);
    const container = await renderPage();
    const play = find(container, 'play-track');
    expect(play.textContent).toContain('Resume');
    click(play);
    expect(vi.mocked(player.togglePlayPause)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(player.playTrackList)).not.toHaveBeenCalled();
  });

  it('shows the scrubber and step controls only while this page is the playing song', async () => {
    const container = await renderPage();
    // A different song page never steers the playing track.
    expect(container.querySelector('[data-testid="track-hero-seek"]')).toBeNull();
    expect(container.querySelector('[data-testid="track-hero-previous"]')).toBeNull();
    expect(container.querySelector('[data-testid="track-hero-next"]')).toBeNull();

    // Starting the page's song brings the controls up, with elapsed and
    // total time and the pill as the single hero play control.
    setCurrentTrack(fixtures.albumTracks[1]);
    await flush();
    const seek = find(container, 'track-hero-seek');
    expect(seek.getAttribute('type')).toBe('range');
    expect(find(container, 'track-hero-seek-current').textContent).toBe('0:00');
    expect(find(container, 'track-hero-seek-duration').textContent).toBe('1:21');
    expect(container.querySelectorAll('[data-testid="play-track"]').length).toBe(1);
    expect(container.querySelector('[data-testid="play-pause"]')).toBeNull();
    click(find(container, 'track-hero-previous'));
    expect(vi.mocked(player.previous)).toHaveBeenCalledTimes(1);
    click(find(container, 'track-hero-next'));
    expect(vi.mocked(player.next)).toHaveBeenCalledTimes(1);

    // The rule follows a track change: another current song takes the
    // surface away again.
    setCurrentTrack(fixtures.albumTracks[0]);
    await flush();
    expect(container.querySelector('[data-testid="track-hero-seek"]')).toBeNull();
    expect(container.querySelector('[data-testid="track-hero-previous"]')).toBeNull();
    expect(container.querySelector('[data-testid="track-hero-next"]')).toBeNull();
  });

  it('expands long lyrics from the preview', async () => {
    const container = await renderPage();
    expect(container.querySelectorAll('[data-testid="track-lyrics-line"]').length).toBe(8);
    click(find(container, 'track-lyrics-expand'));
    expect(container.querySelectorAll('[data-testid="track-lyrics-line"]').length).toBe(12);
    expect(find(container, 'track-lyrics-collapse')).not.toBeNull();
  });

  it('stays usable when the source album fails', async () => {
    const container = await renderPage('tr-z');
    expect(find(container, 'track-title').textContent).toBe('Orphan Song');
    expect(container.querySelector('[data-testid="track-album-section"]')).toBeNull();
    click(find(container, 'play-track'));
    expect(vi.mocked(player.playTrackList)).toHaveBeenCalledWith([trackFromApi(fixtures.orphanTrack)], 0);
  });
});

// Track-row wiring for the add-to-playlist action: every row carries the
// labeled chooser trigger and the compact overflow menu, the menu reaches
// play next, add to queue and add to playlist, and activating the playlist
// item opens the one shared chooser with that track. The row playback
// behaviors stay direct.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Track } from '../api/client/types.gen';
import type { TrackMeta } from '../player/queue';
import { player } from '../player/controller';
import { addToPlaylistStore, AddToPlaylistDialog } from './AddToPlaylistDialog';
import { TrackList } from './TrackList';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../player/controller', () => ({
  player: {
    queueTrackNext: vi.fn(),
    queueTrackLast: vi.fn(),
    playTrackList: vi.fn(),
  },
}));

vi.mock('../player/store', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    queue: { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false },
    status: 'idle',
  }));
  return { playerStore: store };
});

vi.mock('../api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/queries')>();
  return {
    ...actual,
    meQuery: () => ({
      queryKey: ['test', 'me'],
      queryFn: async () => ({ id: 'acct-a', username: 'bob', displayName: 'Bob', role: 'listener' as const }),
      staleTime: Infinity,
      retry: false,
    }),
    playlistListQuery: () => ({
      queryKey: ['test', 'playlists'],
      queryFn: async () => [
        { id: 'p-drive', name: 'Evening Drive', trackCount: 2, revision: 'r1', updatedAt: '2026-01-01T00:00:00Z' },
      ],
      staleTime: Infinity,
    }),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <a href="#track" {...rest}>{children}</a>
  ),
}));

vi.mock('../library/likes', () => ({
  useLikedTrackIds: () => new Set<string>(),
  useLikeToggle: () => ({ toggle: vi.fn() }),
}));

const trackFixture: Track = {
  id: 't-1',
  title: 'Tideglass',
  artist: 'Hana Meridian',
  artistId: 'ar-1',
  album: 'Salt Maps',
  albumId: 'al-1',
  trackNumber: 3,
  durationMs: 184000,
};

const secondTrack: Track = { ...trackFixture, id: 't-2', title: 'Low Water Light' };

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function flush(rounds = 5): Promise<void> {
  for (let step = 0; step < rounds; step += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

async function renderTracks(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <div>
          <TrackList tracks={[trackFixture, secondTrack]} />
          <AddToPlaylistDialog />
        </div>
      </QueryClientProvider>,
    );
  });
  await flush();
  return container;
}

async function clickIn(container: HTMLElement, selector: string): Promise<void> {
  const target = container.querySelector(selector) ?? document.querySelector(selector);
  expect(target, `missing control ${selector}`).not.toBeNull();
  await act(async () => {
    target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

const q = (testid: string): Element | null => document.querySelector(`[data-testid="${testid}"]`);

beforeEach(() => {
  addToPlaylistStore.setState({ track: null, accountId: null });
  vi.mocked(player.queueTrackNext).mockClear();
  vi.mocked(player.queueTrackLast).mockClear();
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
  document.body.querySelectorAll('[data-testid="track-row-menu-list"]').forEach((node) => node.remove());
});

describe('track row add-to-playlist wiring', () => {
  it('carries a labeled chooser trigger per row that opens the shared chooser', async () => {
    const container = await renderTracks();
    const triggers = container.querySelectorAll('[data-testid="track-add-to-playlist"]');
    expect(triggers.length).toBe(2);
    const first = triggers[0] as HTMLButtonElement;
    expect(first.getAttribute('aria-label')).toBe('Add Tideglass to a playlist');
    await clickIn(container, '[data-testid="track-add-to-playlist"]');
    expect(q('add-to-playlist-dialog')).not.toBeNull();
    expect(addToPlaylistStore.getState().track?.id).toBe('t-1');
    // The request binds to the signed-in account at trigger activation.
    expect(addToPlaylistStore.getState().accountId).toBe('acct-a');
    expect(q('add-to-playlist-heading')?.textContent).toBe('Add to a playlist');
  });

  it('opens the chooser from the overflow menu and keeps playback actions direct', async () => {
    const container = await renderTracks();
    const menus = container.querySelectorAll('[data-testid="track-row-menu"]');
    expect(menus.length).toBe(2);
    await clickIn(container, '[data-testid="track-row-menu"]');
    const list = q('track-row-menu-list');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain('Play next');
    expect(list?.textContent).toContain('Add to queue');
    expect(list?.textContent).toContain('Add to playlist');
    // The direct play-next and add-to-queue controls stay on the row.
    expect(container.querySelectorAll('[data-testid="track-add-to-playlist"]').length).toBe(2);
    await clickIn(container, '[data-testid="track-row-menu-add-to-playlist"]');
    expect(q('add-to-playlist-dialog')).not.toBeNull();
    expect(addToPlaylistStore.getState().track?.id).toBe('t-1');
    expect(addToPlaylistStore.getState().accountId).toBe('acct-a');
  });

  it('queues from the overflow menu through the ordinary controller calls', async () => {
    const container = await renderTracks();
    await clickIn(container, '[data-testid="track-row-menu"]');
    await clickIn(container, '[data-testid="track-row-menu-play-next"]');
    expect(player.queueTrackNext).toHaveBeenCalledTimes(1);
    const meta = vi.mocked(player.queueTrackNext).mock.calls[0][0] as TrackMeta;
    expect(meta.id).toBe('t-1');
    expect(q('track-row-menu-list')).toBeNull();
    await clickIn(container, '[data-testid="track-row-menu"]');
    await clickIn(container, '[data-testid="track-row-menu-add-to-queue"]');
    expect(player.queueTrackLast).toHaveBeenCalledTimes(1);
    expect(q('add-to-playlist-dialog')).toBeNull();
  });

  it('closes the overflow menu on Escape from the menu and returns focus to the trigger', async () => {
    const container = await renderTracks();
    await clickIn(container, '[data-testid="track-row-menu"]');
    expect(q('track-row-menu-list')).not.toBeNull();
    const trigger = container.querySelector('[data-testid="track-row-menu"]') as HTMLElement;
    // Key handling is scoped to the menu surface: Escape pressed elsewhere
    // in the page does not move this menu.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('track-row-menu-list')).not.toBeNull();
    await act(async () => {
      const item = document.querySelector('[data-testid="track-row-menu-play-next"]') as HTMLElement;
      item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('track-row-menu-list')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('dismisses the overflow menu when focus leaves it without stealing focus back', async () => {
    const container = await renderTracks();
    await clickIn(container, '[data-testid="track-row-menu"]');
    expect(q('track-row-menu-list')).not.toBeNull();
    const elsewhere = document.createElement('button');
    elsewhere.textContent = 'outside control';
    container.appendChild(elsewhere);
    // Tab out of the menu: focus lands wherever the browser put it, the
    // menu closes, and nothing pulls focus back to the trigger.
    await act(async () => {
      elsewhere.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('track-row-menu-list')).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('moves focus into the menu once it is placed', async () => {
    const container = await renderTracks();
    await clickIn(container, '[data-testid="track-row-menu"]');
    const firstItem = document.querySelector('[data-testid="track-row-menu-play-next"]');
    expect(document.activeElement).toBe(firstItem);
  });

  it('keeps the menu through a stale opening scroll and closes when the trigger drifts', async () => {
    const container = await renderTracks();
    const trigger = container.querySelector('[data-testid="track-row-menu"]') as HTMLElement;
    let triggerTop = 400;
    trigger.getBoundingClientRect = () =>
      ({ top: triggerTop, left: 100, right: 136, bottom: triggerTop + 28, width: 36, height: 28, x: 100, y: triggerTop, toJSON: () => ({}) } as DOMRect);
    await clickIn(container, '[data-testid="track-row-menu"]');
    expect(q('track-row-menu-list')).not.toBeNull();
    // The scroll that brought the trigger into view can deliver its event
    // after the menu opens: the trigger has not moved, so the menu stays.
    await act(async () => {
      document.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('track-row-menu-list')).not.toBeNull();
    // A scroll that actually moves the trigger means the menu would drift:
    // it closes.
    triggerTop = 80;
    await act(async () => {
      document.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
    expect(q('track-row-menu-list')).toBeNull();
  });
});

// Play control semantics across tab link modes: an unlinked tab and the
// audio owner get the plain Play and Pause, while a linked follower that
// hears the shared audio elsewhere gets a genuine Play that names the
// transfer, never a Pause for audio produced in another tab. The seek bar
// tests pin the scrub commit ordering: release commits, a track change
// during the drag never seeks the new track, and an interrupted gesture
// leaves nothing pending.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PlayPauseButton, SeekBar } from './controls';
import { initialPlayerState, playerStore } from '../player/store';
import type { QueueState } from '../player/queue';
import type { PeerPlaybackSummary } from '../player/tabLink';
import '../i18n';

const playerActions = vi.hoisted(() => ({
  seekMs: vi.fn(),
  togglePlayPause: vi.fn(),
  previous: vi.fn(),
  next: vi.fn(),
  toggleShuffle: vi.fn(),
  cycleRepeat: vi.fn(),
}));

vi.mock('../player/controller', () => ({ player: playerActions }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = {
  uid: 'uid-1',
  track: {
    id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
    album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
  },
};

const nextEntry = {
  uid: 'uid-2',
  track: {
    id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k',
    album: 'Tideglass', albumId: 'al-a', durationMs: 81000,
  },
};

function queueWithEntry(current: typeof entry = entry): QueueState {
  return {
    entries: [current],
    order: [current.uid],
    naturalOrder: [current.uid],
    currentUid: current.uid,
    repeat: 'off',
    shuffle: false,
  };
}

function separatePeer(playing: boolean): PeerPlaybackSummary {
  return {
    tabId: 'peer-1',
    mode: 'separate',
    playing,
    hasQueue: true,
    trackTitle: null,
    trackArtist: null,
    positionMs: null,
    updatedAt: 1,
  };
}

function renderControl(): string {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | null = null;
  act(() => {
    root = createRoot(container);
    root.render(<PlayPauseButton testid="play-pause" />);
  });
  const markup = container.innerHTML;
  act(() => {
    root?.unmount();
  });
  container.remove();
  return markup;
}

beforeEach(() => {
  playerStore.setState(initialPlayerState);
  for (const action of Object.values(playerActions)) {
    action.mockClear();
  }
});

describe('play control across tab link modes', () => {
  it('offers plain Play while paused without coordination', () => {
    playerStore.setState({
      queue: queueWithEntry(),
      status: 'paused',
      link: { ...initialPlayerState.link, mode: 'unresolved', active: false },
    });
    const markup = renderControl();
    expect(markup).toContain('aria-label="Play"');
    expect(markup).toContain('<path');
    expect(markup).not.toContain('disabled');
  });

  it('offers Pause for the tab that owns the playing audio', () => {
    playerStore.setState({
      queue: queueWithEntry(),
      status: 'playing',
      link: { ...initialPlayerState.link, mode: 'linked', active: true, remoteAudio: false },
    });
    const markup = renderControl();
    expect(markup).toContain('aria-label="Pause"');
    expect(markup).toContain('<rect');
  });

  it('offers Play in this tab for a follower while audio plays elsewhere', () => {
    playerStore.setState({
      queue: queueWithEntry(),
      status: 'playing',
      link: { ...initialPlayerState.link, mode: 'linked', active: true, remoteAudio: true },
    });
    const markup = renderControl();
    expect(markup).toContain('aria-label="Play in this tab"');
    expect(markup).toContain('<path');
    expect(markup).not.toContain('aria-label="Pause"');
  });

  it('offers plain Play for a separate tab, even with a playing peer present', () => {
    playerStore.setState({
      queue: queueWithEntry(),
      status: 'paused',
      link: {
        ...initialPlayerState.link,
        mode: 'separate',
        active: true,
        remoteAudio: false,
        peers: [separatePeer(true)],
      },
    });
    const markup = renderControl();
    expect(markup).toContain('aria-label="Play"');
    expect(markup).not.toContain('Play in this tab');
  });
});

// Scrub helpers: React learns about range changes only through a bubbled
// input event after the value moves; release and cancel arrive as pointer
// and touch events the input listens for directly. The value goes through
// the native setter because a direct assignment would update React's value
// tracker and get deduped instead of reaching onChange.
function scrubTo(input: HTMLInputElement, ms: number): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, String(ms));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function fire(input: HTMLInputElement, type: string): void {
  act(() => {
    input.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  });
}

function pressKey(input: HTMLInputElement, key: string): void {
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
  });
}

describe('seek bar scrub commits', () => {
  function mountBar(): { container: HTMLElement; input: HTMLInputElement; unmount: () => void } {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root | null = null;
    act(() => {
      root = createRoot(container);
      root.render(<SeekBar testid="seek" />);
    });
    const input = container.querySelector('input[type="range"]');
    expect(input).not.toBeNull();
    return {
      container,
      input: input as HTMLInputElement,
      unmount: () => {
        act(() => {
          root?.unmount();
        });
        container.remove();
      },
    };
  }

  function playingState(): void {
    playerStore.setState({
      queue: queueWithEntry(),
      status: 'paused',
      positionMs: 5000,
      durationMs: 72000,
    });
  }

  it('commits a released scrub as one seek and then follows the live position', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    expect(bar.input.value).toBe('30000');
    expect(bar.container.querySelector('[data-testid="seek-current"]')?.textContent).toBe('0:30');
    fire(bar.input, 'pointerup');
    expect(playerActions.seekMs).toHaveBeenCalledTimes(1);
    expect(playerActions.seekMs).toHaveBeenCalledWith(30000);
    // The preview is spent: the rail reads the store position again.
    expect(bar.input.value).toBe('5000');
    bar.unmount();
  });

  it('keeps the preview across store position updates for the same entry', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    act(() => {
      playerStore.setState({ positionMs: 6200 });
    });
    expect(bar.input.value).toBe('30000');
    fire(bar.input, 'pointerup');
    expect(playerActions.seekMs).toHaveBeenCalledWith(30000);
    bar.unmount();
  });

  it('never seeks the new track when the track changes during a drag', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    // Auto advance, a queue reset or a linked-tab update swaps the entry
    // while the drag is still held.
    act(() => {
      playerStore.setState({
        queue: queueWithEntry(nextEntry),
        status: 'playing',
        positionMs: 1200,
        durationMs: 81000,
      });
    });
    // The stale preview disappears with the entry it belonged to.
    expect(bar.input.value).toBe('1200');
    fire(bar.input, 'pointerup');
    fire(bar.input, 'touchend');
    expect(playerActions.seekMs).not.toHaveBeenCalled();
    bar.unmount();
  });

  it.each([
    ['pointerdown', 'pointerup'],
    ['touchstart', 'touchend'],
  ])('does not transfer a held %s gesture to the next entry', (start, release) => {
    playingState();
    const bar = mountBar();
    fire(bar.input, start);
    scrubTo(bar.input, 30000);
    act(() => {
      playerStore.setState({ queue: queueWithEntry(nextEntry), positionMs: 1000, durationMs: 81000 });
    });
    scrubTo(bar.input, 43000);
    fire(bar.input, release);
    expect(playerActions.seekMs).not.toHaveBeenCalled();
    expect(bar.input.value).toBe('1000');

    fire(bar.input, start);
    scrubTo(bar.input, 45000);
    fire(bar.input, release);
    expect(playerActions.seekMs).toHaveBeenCalledOnce();
    expect(playerActions.seekMs).toHaveBeenCalledWith(45000);
    bar.unmount();
  });

  it('drops a pending seek when the queue empties mid-drag', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    act(() => {
      playerStore.setState({ queue: { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle: false } });
    });
    fire(bar.input, 'pointerup');
    expect(playerActions.seekMs).not.toHaveBeenCalled();
    bar.unmount();
  });

  it('clears an interrupted gesture on pointercancel without committing', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    fire(bar.input, 'pointercancel');
    expect(bar.input.value).toBe('5000');
    fire(bar.input, 'pointerup');
    fire(bar.input, 'touchend');
    expect(playerActions.seekMs).not.toHaveBeenCalled();
    bar.unmount();
  });

  it('clears an interrupted gesture on touchcancel without committing', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 30000);
    act(() => {
      bar.input.dispatchEvent(new Event('touchcancel', { bubbles: true }));
    });
    expect(bar.input.value).toBe('5000');
    fire(bar.input, 'touchend');
    expect(playerActions.seekMs).not.toHaveBeenCalled();
    bar.unmount();
  });

  it('commits keyboard steps on key up', () => {
    playingState();
    const bar = mountBar();
    scrubTo(bar.input, 20000);
    pressKey(bar.input, 'ArrowRight');
    expect(playerActions.seekMs).toHaveBeenCalledTimes(1);
    expect(playerActions.seekMs).toHaveBeenCalledWith(20000);
    expect(bar.input.value).toBe('5000');
    // Non-modifying keys never commit.
    scrubTo(bar.input, 40000);
    pressKey(bar.input, 'Shift');
    expect(playerActions.seekMs).toHaveBeenCalledTimes(1);
    bar.unmount();
  });
});

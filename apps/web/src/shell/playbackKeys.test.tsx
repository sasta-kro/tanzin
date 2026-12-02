// The global space shortcut: the browsing surface toggles playback, while
// interactive controls and any open modal dialog own the key, including a
// focus that fell back to the body through a removed control.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useGlobalPlaybackKeys } from './playbackKeys';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  togglePlayPause: vi.fn(),
}));

vi.mock('../player/controller', () => ({
  player: mocks,
}));

function HookedSurface() {
  useGlobalPlaybackKeys();
  return <div data-testid="playback-surface" />;
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

async function renderSurface(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => {
    root.render(<HookedSurface />);
  });
  return document.querySelector('[data-testid="playback-surface"]') as HTMLElement;
}

async function pressSpace(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  mocks.togglePlayPause.mockClear();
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

describe('global playback keys', () => {
  it('toggles playback from the plain browsing surface', async () => {
    const surface = await renderSurface();
    await pressSpace(surface);
    expect(mocks.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('suppresses the shortcut while a modal dialog is open', async () => {
    const surface = await renderSurface();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    await pressSpace(surface);
    expect(mocks.togglePlayPause).not.toHaveBeenCalled();
    // Focus that fell back to the body is suppressed the same way.
    await pressSpace(document.body);
    expect(mocks.togglePlayPause).not.toHaveBeenCalled();
    dialog.remove();
    // Closing the dialog hands the surface back to the shortcut.
    await pressSpace(surface);
    expect(mocks.togglePlayPause).toHaveBeenCalledTimes(1);
  });

  it('never fires on interactive controls or already-handled keys', async () => {
    const surface = await renderSurface();
    const button = document.createElement('button');
    document.body.appendChild(button);
    await pressSpace(button);
    expect(mocks.togglePlayPause).not.toHaveBeenCalled();
    const prevented = new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true });
    prevented.preventDefault();
    await act(async () => {
      surface.dispatchEvent(prevented);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.togglePlayPause).not.toHaveBeenCalled();
  });
});

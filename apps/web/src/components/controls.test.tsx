// Play control semantics across tab link modes: an unlinked tab and the
// audio owner get the plain Play and Pause, while a linked follower that
// hears the shared audio elsewhere gets a genuine Play that names the
// transfer, never a Pause for audio produced in another tab.

import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PlayPauseButton } from './controls';
import { initialPlayerState, playerStore } from '../player/store';
import type { QueueState } from '../player/queue';
import type { PeerPlaybackSummary } from '../player/tabLink';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = {
  uid: 'uid-1',
  track: {
    id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k',
    album: 'Tideglass', albumId: 'al-a', durationMs: 72000,
  },
};

function queueWithEntry(): QueueState {
  return {
    entries: [entry],
    order: ['uid-1'],
    naturalOrder: ['uid-1'],
    currentUid: 'uid-1',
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

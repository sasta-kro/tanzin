// Optional Media Session integration. Every capability is feature-detected
// so browsers without native media controls simply skip the wiring.

import type { QueueEntry } from './queue';

export interface MediaSessionHandlers {
  play: () => void;
  pause: () => void;
  previous: () => void;
  next: () => void;
  stop: () => void;
  seekTo: (positionMs: number) => void;
  seekBy: (deltaMs: number) => void;
}

function mediaSession(): MediaSession | null {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
    return null;
  }
  return navigator.mediaSession;
}

export function mediaSessionSupported(): boolean {
  return mediaSession() != null;
}

export function syncMediaSession(entry: QueueEntry | undefined, artworkUrl: string | null, playing: boolean, handlers: MediaSessionHandlers): void {
  const session = mediaSession();
  if (session == null) return;

  if (entry == null) {
    session.metadata = null;
    session.playbackState = 'none';
    return;
  }
  try {
    session.metadata = new MediaMetadata({
      title: entry.track.title,
      artist: entry.track.artist,
      album: entry.track.album,
      artwork: artworkUrl != null ? [{ src: artworkUrl, sizes: '300x300', type: 'image/jpeg' }] : [],
    });
  } catch {
    // MediaMetadata construction is harmless to skip on odd browsers.
  }

  const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
    ['play', handlers.play],
    ['pause', handlers.pause],
    ['previoustrack', handlers.previous],
    ['nexttrack', handlers.next],
    ['stop', handlers.stop],
    ['seekto', (details: MediaSessionActionDetails) => {
      if (typeof details.seekTime === 'number') handlers.seekTo(details.seekTime * 1000);
    }],
    ['seekbackward', (details: MediaSessionActionDetails) => {
      handlers.seekBy(-(details.seekOffset ?? 10) * 1000);
    }],
    ['seekforward', (details: MediaSessionActionDetails) => {
      handlers.seekBy((details.seekOffset ?? 10) * 1000);
    }],
  ];
  for (const [action, handler] of actions) {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // The action is unsupported on this browser; leave it unset.
    }
  }
  session.playbackState = playing ? 'playing' : 'paused';
}

export function syncMediaSessionPosition(durationSeconds: number, positionSeconds: number): void {
  const session = mediaSession();
  if (session == null || typeof session.setPositionState !== 'function') return;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return;
  try {
    session.setPositionState({
      duration: durationSeconds,
      position: Math.min(Math.max(positionSeconds, 0), durationSeconds),
      playbackRate: 1,
    });
  } catch {
    // Position state is best-effort.
  }
}

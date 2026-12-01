import { describe, expect, it } from 'vitest';
import { emptyQueue, playTracks, type TrackMeta } from './queue';
import {
  bindCandidate,
  bindingValid,
  carryPlaybackElementState,
  preloadCandidateUid,
  preloadSuppressed,
  type PreloadContext,
} from './preload';

const tracks: TrackMeta[] = [
  { id: 'tr-1', title: 'One', artist: 'A', album: 'X', durationMs: 72000 },
  { id: 'tr-2', title: 'Two', artist: 'A', album: 'X', durationMs: 18000 },
  { id: 'tr-3', title: 'Three', artist: 'A', album: 'X', durationMs: 15000 },
];

function context(overrides: Partial<PreloadContext> = {}): PreloadContext {
  return { quality: 'original', accept: 'mp3,flac', accountId: 'acc-1', saveData: false, ...overrides };
}

describe('preload candidates', () => {
  it('follows the play order and wraps under repeat-all', () => {
    let queue = playTracks(emptyQueue(), tracks, 0);
    expect(preloadCandidateUid(queue)).toBe(queue.entries[1].uid);

    queue = { ...queue, currentUid: queue.entries[2].uid };
    expect(preloadCandidateUid(queue)).toBeNull();
    expect(preloadCandidateUid({ ...queue, repeat: 'all' })).toBe(queue.entries[0].uid);

    // Repeat one replays the current entry: nothing to buffer ahead.
    expect(preloadCandidateUid({ ...queue, repeat: 'one' })).toBeNull();
  });

  it('yields nothing for an empty or unloaded queue', () => {
    expect(preloadCandidateUid(emptyQueue())).toBeNull();
  });
});

describe('preload suppression', () => {
  it('suppresses for reduced data, sign-out and Data saver', () => {
    expect(preloadSuppressed(context())).toBe(false);
    expect(preloadSuppressed(context({ quality: 'datasaver' }))).toBe(true);
    expect(preloadSuppressed(context({ saveData: true }))).toBe(true);
    expect(preloadSuppressed(context({ accountId: null }))).toBe(true);
    // Original and Standard preloads are allowed; Data saver is the only
    // quality mode that suppresses.
    expect(preloadSuppressed(context({ quality: 'standard' }))).toBe(false);
  });
});

describe('preload binding', () => {
  it('stays valid only for the exact decision context', () => {
    const queue = playTracks(emptyQueue(), tracks, 0);
    const uid = queue.entries[1].uid;
    const binding = bindCandidate(uid, context());

    expect(bindingValid(binding, context(), uid)).toBe(true);

    // The same next UID with a changed quality mode is stale: the candidate
    // may now need conversion, so the old buffer must never promote.
    expect(bindingValid(binding, context({ quality: 'standard' }), uid)).toBe(false);
    expect(bindingValid(binding, context({ quality: 'datasaver' }), uid)).toBe(false);

    // A changed capability hint or account is equally stale.
    expect(bindingValid(binding, context({ accept: 'mp3' }), uid)).toBe(false);
    expect(bindingValid(binding, context({ accountId: 'acc-2' }), uid)).toBe(false);

    // A different entry is not covered by the binding at all.
    expect(bindingValid(binding, context(), queue.entries[2].uid)).toBe(false);
  });
});

describe('playback element state carry', () => {
  it('copies volume and mute from the outgoing element', () => {
    const source = document.createElement('audio');
    source.volume = 0.3;
    source.muted = true;
    const target = document.createElement('audio');
    carryPlaybackElementState(target, source, 1, false);
    expect(target.volume).toBe(0.3);
    expect(target.muted).toBe(true);
  });

  it('falls back to the store values without an outgoing element', () => {
    const target = document.createElement('audio');
    carryPlaybackElementState(target, null, 0.15, false);
    expect(target.volume).toBe(0.15);
    expect(target.muted).toBe(false);
  });
});

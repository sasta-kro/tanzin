import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackMeta } from '../player/queue';

// The controller is mocked: these tests pin the order of the calls the
// helper makes, not the queue math itself, which queue.test.ts owns.
vi.mock('../player/controller', () => ({
  player: {
    playTrackList: vi.fn(),
    toggleShuffle: vi.fn(),
  },
}));

import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { playSelectionInOrder, playSelectionShuffled } from './playback';

const tracks: TrackMeta[] = [
  { id: 'tr-a', title: 'Tideglass', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', durationMs: 72000 },
  { id: 'tr-b', title: 'Low Water Light', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', durationMs: 81000 },
  { id: 'tr-c', title: 'Ferry Lights', artist: 'Kesh Harbor', artistId: 'ar-k', album: 'Tideglass', albumId: 'al-a', durationMs: 64000 },
];

function setShuffle(shuffle: boolean): void {
  playerStore.setState({
    queue: { entries: [], order: [], naturalOrder: [], currentUid: null, repeat: 'off', shuffle },
  });
}

const playCalls = () => vi.mocked(player.playTrackList).mock.calls;
const toggleCalls = () => vi.mocked(player.toggleShuffle).mock.calls;
const playOrder = () => vi.mocked(player.playTrackList).mock.invocationCallOrder[0];
const toggleOrder = () => vi.mocked(player.toggleShuffle).mock.invocationCallOrder[0];

beforeEach(() => {
  vi.mocked(player.playTrackList).mockClear();
  vi.mocked(player.toggleShuffle).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('playSelectionInOrder', () => {
  it('plays from the first track without touching shuffle when shuffle is off', () => {
    setShuffle(false);
    playSelectionInOrder(tracks);
    expect(playCalls()).toEqual([[tracks, 0]]);
    expect(toggleCalls()).toEqual([]);
  });

  it('turns shuffle off before playing when it was on', () => {
    setShuffle(true);
    playSelectionInOrder(tracks);
    expect(playCalls()).toEqual([[tracks, 0]]);
    expect(toggleCalls()).toEqual([[]]);
    expect(toggleOrder()).toBeLessThan(playOrder());
  });

  it('does nothing for an empty list', () => {
    setShuffle(true);
    playSelectionInOrder([]);
    expect(playCalls()).toEqual([]);
    expect(toggleCalls()).toEqual([]);
  });
});

describe('playSelectionShuffled', () => {
  it('picks a random start and turns shuffle on when it was off', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    setShuffle(false);
    playSelectionShuffled(tracks);
    expect(playCalls()).toEqual([[tracks, 1]]);
    expect(toggleCalls()).toEqual([[]]);
    expect(playOrder()).toBeLessThan(toggleOrder());
  });

  it('keeps shuffle on with a random start when it was already on', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    setShuffle(true);
    playSelectionShuffled(tracks);
    expect(playCalls()).toEqual([[tracks, 2]]);
    expect(toggleCalls()).toEqual([]);
  });

  it('does nothing for an empty list', () => {
    setShuffle(false);
    playSelectionShuffled([]);
    expect(playCalls()).toEqual([]);
    expect(toggleCalls()).toEqual([]);
  });
});

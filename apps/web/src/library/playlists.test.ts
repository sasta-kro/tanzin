// The local playlist track finder: folding, field scoping, playlist order
// and repeated occurrences. Pure logic over the loaded entries only.

import { describe, expect, it } from 'vitest';
import type { Track } from '../api/client/types.gen';
import { foldSearchText, matchPlaylistTracks } from './playlists';

const track = (over: Partial<Track> & Pick<Track, 'id'>): Track => ({
  title: '',
  artist: '',
  album: '',
  durationMs: 0,
  ...over,
});

const entries: Track[] = [
  track({ id: 'tr-1', title: 'Nightdrive', artist: 'Kesh Harbor', album: 'Café Lights' }),
  track({ id: 'tr-2', title: 'Low Tide', artist: 'Marea', album: 'Saltwater' }),
  track({ id: 'tr-1', title: 'Nightdrive', artist: 'Kesh Harbor', album: 'Café Lights' }),
  track({ id: 'tr-3', title: 'Fullwidth Ｎｉｇｈｔ', artist: 'Opera ﬁne', album: 'Ligatures' }),
  track({ id: 'tr-4', title: 'Quiet Room', artist: 'Élodie', album: 'Morning ﬂoor' }),
];

const positions = (matches: ReturnType<typeof matchPlaylistTracks>) =>
  matches?.map((entry) => entry.position) ?? null;

describe('matchPlaylistTracks', () => {
  it('answers null for a blank or whitespace-only query', () => {
    expect(matchPlaylistTracks(entries, '')).toBeNull();
    expect(matchPlaylistTracks(entries, '   ')).toBeNull();
  });

  it('folds case and surrounding whitespace', () => {
    expect(positions(matchPlaylistTracks(entries, '  NIGHTdrive '))).toEqual([0, 2]);
  });

  it('folds accents on either side', () => {
    expect(positions(matchPlaylistTracks(entries, 'cafe'))).toEqual([0, 2]);
    expect(positions(matchPlaylistTracks(entries, 'Café'))).toEqual([0, 2]);
    expect(positions(matchPlaylistTracks(entries, 'elodie'))).toEqual([4]);
  });

  it('folds compatibility forms such as fullwidth letters and ligatures', () => {
    expect(positions(matchPlaylistTracks(entries, 'ﬁne'))).toEqual([3]);
    expect(positions(matchPlaylistTracks(entries, 'ｎｉｇｈｔ'))).toEqual([0, 2, 3]);
    expect(positions(matchPlaylistTracks(entries, 'floor'))).toEqual([4]);
    expect(foldSearchText('Ｎｉｇｈｔ')).toBe('night');
  });

  it('matches every entry field and never spans fields', () => {
    expect(positions(matchPlaylistTracks(entries, 'marea'))).toEqual([1]);
    expect(positions(matchPlaylistTracks(entries, 'saltwater'))).toEqual([1]);
    expect(positions(matchPlaylistTracks(entries, 'low saltwater'))).toEqual([]);
  });

  it('keeps playlist order and reports the original position of each occurrence', () => {
    const matches = matchPlaylistTracks(entries, 'nightdrive');
    expect(matches?.map((entry) => entry.track.id)).toEqual(['tr-1', 'tr-1']);
    expect(positions(matches)).toEqual([0, 2]);
  });
});

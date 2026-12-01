import { describe, expect, it } from 'vitest';
import type { PlaylistSummary } from '../api/client/types.gen';
import {
  buildPlaylistTree,
  collectTagChoices,
  descendantIds,
  matchesTagSelection,
  parentChoices,
} from './organization';

function summary(id: string, parentId?: string, tags?: string[]): PlaylistSummary {
  return {
    id,
    name: id,
    trackCount: 1,
    revision: 'r',
    updatedAt: '2026-01-01T00:00:00Z',
    ...(parentId != null ? { parentId } : {}),
    ...(tags != null ? { tags } : {}),
  };
}

describe('buildPlaylistTree', () => {
  it('nests children under their parents and keeps the rest at the root', () => {
    const tree = buildPlaylistTree([
      summary('root-a'),
      summary('child-a1', 'root-a'),
      summary('grandchild', 'child-a1'),
      summary('root-b'),
    ]);
    expect(tree.roots.map((branch) => branch.playlist.id)).toEqual(['root-a', 'root-b']);
    const child = tree.byId.get('child-a1');
    expect(child?.playlist.id).toBe('child-a1');
    expect(tree.roots[0].children.map((branch) => branch.playlist.id)).toEqual(['child-a1']);
    expect(child?.children.map((branch) => branch.playlist.id)).toEqual(['grandchild']);
  });

  it('falls back to the root when the parent is missing from the list', () => {
    const tree = buildPlaylistTree([summary('orphan', 'deleted-parent'), summary('other')]);
    expect(tree.roots.map((branch) => branch.playlist.id)).toEqual(['orphan', 'other']);
    expect(tree.roots[0].children).toEqual([]);
  });

  it('degrades looping stale links to the root instead of hanging', () => {
    const tree = buildPlaylistTree([summary('a', 'b'), summary('b', 'a'), summary('self', 'self')]);
    expect(tree.roots.map((branch) => branch.playlist.id).sort()).toEqual(['a', 'b', 'self']);
    for (const branch of tree.roots) {
      expect(branch.children).toEqual([]);
    }
  });
});

describe('collectTagChoices', () => {
  it('collects distinct labels in first-seen order, folding case', () => {
    const choices = collectTagChoices([
      summary('p1', undefined, ['Chill', 'focus']),
      summary('p2', undefined, ['CHILL', 'Road']),
      summary('p3', undefined, []),
    ]);
    expect(choices).toEqual(['Chill', 'focus', 'Road']);
  });

  it('answers no choices for an untagged library', () => {
    expect(collectTagChoices([summary('p1'), summary('p2', 'p1')])).toEqual([]);
  });
});

describe('matchesTagSelection', () => {
  const tags = ['Chill', 'Focus'];

  it('any mode needs one shared label', () => {
    expect(matchesTagSelection(tags, ['chill'], 'any')).toBe(true);
    expect(matchesTagSelection(tags, ['CHILL'], 'any')).toBe(true);
    expect(matchesTagSelection(tags, ['road'], 'any')).toBe(false);
    expect(matchesTagSelection(undefined, ['chill'], 'any')).toBe(false);
  });

  it('all mode needs every selected label', () => {
    expect(matchesTagSelection(tags, ['chill', 'FOCUS'], 'all')).toBe(true);
    expect(matchesTagSelection(tags, ['chill', 'road'], 'all')).toBe(false);
    expect(matchesTagSelection(['chill'], ['chill', 'focus'], 'all')).toBe(false);
  });

  it('answers false for an empty selection', () => {
    expect(matchesTagSelection(tags, [], 'any')).toBe(false);
  });
});

describe('parentChoices', () => {
  it('excludes the playlist itself and its descendants', () => {
    const playlists = [
      summary('target'),
      summary('child', 'target'),
      summary('grandchild', 'child'),
      summary('unrelated'),
    ];
    const choices = parentChoices(playlists, 'target');
    expect(choices.map((playlist) => playlist.id)).toEqual(['unrelated']);
  });

  it('keeps every other playlist when the target has no descendants', () => {
    const playlists = [summary('target'), summary('a'), summary('b')];
    expect(parentChoices(playlists, 'target').map((playlist) => playlist.id)).toEqual(['a', 'b']);
  });
});

describe('descendantIds', () => {
  it('collects descendants at any depth', () => {
    const playlists = [
      summary('root'),
      summary('a', 'root'),
      summary('b', 'root'),
      summary('a1', 'a'),
      summary('a1x', 'a1'),
      summary('stranger'),
    ];
    expect(descendantIds(playlists, 'root')).toEqual(new Set(['a', 'b', 'a1', 'a1x']));
    expect(descendantIds(playlists, 'stranger')).toEqual(new Set());
  });
});

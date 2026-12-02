import { describe, expect, it } from 'vitest';
import type { PlaylistSummary } from '../api/client/types.gen';
import {
  buildPlaylistTree,
  collectTagChoices,
  descendantIds,
  matchPlaylistsByName,
  parentChoices,
  sortPlaylistTree,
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

function named(id: string, name: string, parentId?: string): PlaylistSummary {
  return { ...summary(id, parentId), name };
}

function stamped(id: string, name: string, updatedAt: string, parentId?: string): PlaylistSummary {
  return { ...named(id, name, parentId), updatedAt };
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

describe('matchPlaylistsByName', () => {
  it('answers null for a blank or whitespace-only query', () => {
    const playlists = [named('a', 'Chill Mix'), named('b', 'Focus')];
    expect(matchPlaylistsByName(playlists, '')).toBeNull();
    expect(matchPlaylistsByName(playlists, '   ')).toBeNull();
    expect(matchPlaylistsByName(playlists, '\t\n')).toBeNull();
  });

  it('matches exact and partial names case-insensitively', () => {
    const playlists = [named('a', 'Chill Mix'), named('b', 'Focus')];
    const exact = matchPlaylistsByName(playlists, 'Chill Mix');
    const partial = matchPlaylistsByName(playlists, 'chill');
    const middle = matchPlaylistsByName(playlists, 'LL M');
    const upper = matchPlaylistsByName(playlists, 'FOCUS');
    expect(exact?.map((match) => match.playlist.id)).toEqual(['a']);
    expect(partial?.map((match) => match.playlist.id)).toEqual(['a']);
    expect(middle?.map((match) => match.playlist.id)).toEqual(['a']);
    expect(upper?.map((match) => match.playlist.id)).toEqual(['b']);
  });

  it('ignores surrounding whitespace on the query', () => {
    const playlists = [named('a', 'Chill Mix'), named('b', 'Focus')];
    const padded = matchPlaylistsByName(playlists, '  chill mix  ');
    expect(padded?.map((match) => match.playlist.id)).toEqual(['a']);
  });

  it('matches canonically equivalent Unicode names', () => {
    const playlists = [named('a', 'Café')];
    const matches = matchPlaylistsByName(playlists, 'CAFE\u0301');
    expect(matches?.map((match) => match.playlist.id)).toEqual(['a']);
  });

  it('carries the root-first ancestor chain for a nested match', () => {
    const playlists = [
      named('root', 'Others'),
      named('child', 'Deep Mix', 'root'),
      named('grandchild', 'Late Night', 'child'),
    ];
    const matches = matchPlaylistsByName(playlists, 'late');
    expect(matches?.map((match) => match.playlist.id)).toEqual(['grandchild']);
    expect(matches?.[0].ancestors.map((ancestor) => ancestor.id)).toEqual(['root', 'child']);
    const roots = matchPlaylistsByName(playlists, 'others');
    expect(roots?.[0].ancestors).toEqual([]);
  });

  it('keeps similarly named duplicates as separate matches with their own context', () => {
    const playlists = [
      named('root-a', 'Road'),
      named('dup-a', 'Chill Mix', 'root-a'),
      named('root-b', 'Study'),
      named('dup-b', 'Chill Mix', 'root-b'),
    ];
    const matches = matchPlaylistsByName(playlists, 'chill mix');
    expect(matches?.map((match) => match.playlist.id)).toEqual(['dup-a', 'dup-b']);
    expect(matches?.[0].ancestors.map((ancestor) => ancestor.id)).toEqual(['root-a']);
    expect(matches?.[1].ancestors.map((ancestor) => ancestor.id)).toEqual(['root-b']);
  });

  it('answers no matches without dropping the query state', () => {
    const playlists = [named('a', 'Chill Mix')];
    expect(matchPlaylistsByName(playlists, 'jazz')).toEqual([]);
  });

  it('keeps a match whose parent left the list, with a truncated chain', () => {
    const playlists = [named('orphan', 'Late Night', 'deleted-parent')];
    const matches = matchPlaylistsByName(playlists, 'late');
    expect(matches?.map((match) => match.playlist.id)).toEqual(['orphan']);
    expect(matches?.[0].ancestors).toEqual([]);
  });

  it('degrades looping stale links instead of hanging', () => {
    const playlists = [named('a', 'Loop A', 'b'), named('b', 'Loop B', 'a')];
    const matches = matchPlaylistsByName(playlists, 'loop');
    expect(matches?.map((match) => match.playlist.id).sort()).toEqual(['a', 'b']);
    // Each entry keeps the one resolvable parent as context and stops at
    // the loop rather than hanging.
    expect(matches?.find((match) => match.playlist.id === 'a')?.ancestors.map((ancestor) => ancestor.id)).toEqual(['b']);
    expect(matches?.find((match) => match.playlist.id === 'b')?.ancestors.map((ancestor) => ancestor.id)).toEqual(['a']);
  });
});

describe('sortPlaylistTree', () => {
  it('keeps the reported order unchanged for the default choice', () => {
    const playlists = [named('b', 'Beta'), named('a', 'Alpha')];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'default', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['b', 'a']);
  });

  it('sorts roots by name with the locale collation instead of code points', () => {
    const playlists = [named('b', 'Banana'), named('c', 'apple'), named('a', 'Cherry')];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'name', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['c', 'b', 'a']);
  });

  it('lets the listener language change the name order', () => {
    const playlists = [named('z', 'Zebra'), named('a', 'Ärger')];
    const tree = buildPlaylistTree(playlists);
    const english = sortPlaylistTree(tree.roots, 'name', 'en');
    const swedish = sortPlaylistTree(tree.roots, 'name', 'sv');
    expect(english.map((branch) => branch.playlist.id)).toEqual(['a', 'z']);
    expect(swedish.map((branch) => branch.playlist.id)).toEqual(['z', 'a']);
  });

  it('sorts every nested sibling group while keeping the hierarchy', () => {
    const playlists = [
      named('root-b', 'Beta'),
      named('child-late', 'Late', 'root-b'),
      named('child-early', 'Early', 'root-b'),
      named('grandchild-2', 'Zulu', 'child-late'),
      named('grandchild-1', 'Alpha', 'child-late'),
      named('root-a', 'Alpha'),
    ];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'name', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['root-a', 'root-b']);
    expect(ordered[1].children.map((branch) => branch.playlist.id)).toEqual(['child-early', 'child-late']);
    const late = ordered[1].children[1];
    expect(late.children.map((branch) => branch.playlist.id)).toEqual(['grandchild-1', 'grandchild-2']);
  });

  it('sorts orphans of missing parents together with the roots', () => {
    const playlists = [named('zeta', 'Zeta'), named('orphan', 'Alpha', 'deleted-parent')];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'name', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['orphan', 'zeta']);
  });

  it('keeps duplicate names in the reported order', () => {
    const playlists = [named('second', 'Chill Mix'), named('first', 'Chill Mix'), named('aaa', 'Able')];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'name', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['aaa', 'second', 'first']);
  });

  it('puts the most recently updated sibling first', () => {
    const playlists = [
      stamped('old', 'Old', '2026-01-01T00:00:00Z'),
      stamped('new', 'New', '2026-03-01T00:00:00Z'),
      stamped('mid', 'Mid', '2026-02-01T00:00:00Z'),
    ];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'updatedAt', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['new', 'mid', 'old']);
  });

  it('keeps equal update stamps in the reported order at every level', () => {
    const playlists = [
      stamped('root-b', 'Beta', '2026-02-01T00:00:00Z'),
      stamped('c-2', 'Same', '2026-01-01T00:00:00Z', 'root-b'),
      stamped('c-1', 'Same', '2026-01-01T00:00:00Z', 'root-b'),
      stamped('root-a', 'Alpha', '2026-02-01T00:00:00Z'),
    ];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'updatedAt', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['root-b', 'root-a']);
    expect(ordered[0].children.map((branch) => branch.playlist.id)).toEqual(['c-2', 'c-1']);
  });

  it('treats an unparseable stamp as the epoch instead of throwing', () => {
    const playlists = [
      stamped('broken', 'Broken', 'not-a-date'),
      stamped('fresh', 'Fresh', '2026-05-01T00:00:00Z'),
    ];
    const tree = buildPlaylistTree(playlists);
    const ordered = sortPlaylistTree(tree.roots, 'updatedAt', 'en');
    expect(ordered.map((branch) => branch.playlist.id)).toEqual(['fresh', 'broken']);
  });

  it('leaves the reported tree untouched for later reuse', () => {
    const playlists = [named('b', 'Beta'), named('a', 'Alpha')];
    const tree = buildPlaylistTree(playlists);
    sortPlaylistTree(tree.roots, 'name', 'en');
    expect(tree.roots.map((branch) => branch.playlist.id)).toEqual(['b', 'a']);
  });
});

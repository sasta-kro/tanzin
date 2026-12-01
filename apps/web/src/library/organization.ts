import type { PlaylistSummary } from '../api/client/types.gen';

// Playlist organization helpers shared by the Library hierarchy and the
// playlist detail editor. All logic is pure: the playlist summaries arrive
// from the list query and every derived structure tolerates a parent that
// no longer resolves, matching the server's root fallback.

export interface PlaylistBranch {
  playlist: PlaylistSummary;
  children: PlaylistBranch[];
}

export interface PlaylistTree {
  roots: PlaylistBranch[];
  byId: Map<string, PlaylistBranch>;
}

// Builds the nesting tree from library summaries. A parent that the list no
// longer carries leaves its children at the root, and a stale mixed view
// whose parent links loop degrades to the root rather than hanging.
export function buildPlaylistTree(playlists: PlaylistSummary[]): PlaylistTree {
  const byId = new Map<string, PlaylistBranch>();
  for (const playlist of playlists) {
    byId.set(playlist.id, { playlist, children: [] });
  }
  const roots: PlaylistBranch[] = [];
  for (const playlist of playlists) {
    const branch = byId.get(playlist.id);
    if (branch == null) continue;
    const parentID = resolveParent(playlist, byId, playlists.length);
    if (parentID == null) {
      roots.push(branch);
    } else {
      byId.get(parentID)?.children.push(branch);
    }
  }
  return { roots, byId };
}

// resolveParent returns the identifier of the playlist's direct resolvable
// parent, or null at the root. The upward walk from the parent only guards
// against stale mixed snapshots that loop; server data always terminates.
function resolveParent(
  playlist: PlaylistSummary,
  byId: Map<string, PlaylistBranch>,
  bound: number,
): string | null {
  if (playlist.parentId == null) return null;
  const parentBranch = byId.get(playlist.parentId);
  if (parentBranch == null || parentBranch.playlist.id === playlist.id) return null;
  const visited = new Set<string>([playlist.id, parentBranch.playlist.id]);
  let current = parentBranch.playlist;
  while (current.parentId != null) {
    const next = byId.get(current.parentId);
    if (next == null || visited.has(next.playlist.id)) return null;
    visited.add(next.playlist.id);
    if (visited.size > bound + 1) return null;
    current = next.playlist;
  }
  return parentBranch.playlist.id;
}

// Collects the distinct tag choices of the library in first-seen order,
// folding case so equal labels of different spelling stay one choice that
// keeps the first spelling seen.
export function collectTagChoices(playlists: PlaylistSummary[]): string[] {
  const seen = new Set<string>();
  const choices: string[] = [];
  for (const playlist of playlists) {
    for (const tag of playlist.tags ?? []) {
      const folded = foldTag(tag);
      if (seen.has(folded)) continue;
      seen.add(folded);
      choices.push(tag);
    }
  }
  return choices;
}

export function foldTag(tag: string): string {
  return tag.trim().toLowerCase();
}

// Reports whether one playlist's tags satisfy a selection: any mode needs
// one shared label, all mode needs every selected label. Both sides fold
// case, so callers may pass the labels exactly as displayed.
export function matchesTagSelection(
  playlistTags: Array<string> | undefined,
  selection: string[],
  mode: TagFilterMode,
): boolean {
  if (selection.length === 0) return false;
  const carried = new Set((playlistTags ?? []).map(foldTag));
  const foldedSelection = selection.map(foldTag);
  if (mode === 'any') {
    return foldedSelection.some((tag) => carried.has(tag));
  }
  return foldedSelection.every((tag) => carried.has(tag));
}

export type TagFilterMode = 'any' | 'all';

// The playlists the parent picker may offer: every playlist except the one
// being organized and its own descendants, so a choice made in the editor
// can never request a cycle.
export function parentChoices(playlists: PlaylistSummary[], playlistId: string): PlaylistSummary[] {
  const excluded = descendantIds(playlists, playlistId);
  excluded.add(playlistId);
  return playlists.filter((playlist) => !excluded.has(playlist.id));
}

// The identifiers of every playlist nested under the given one, at any
// depth. Mixed stale views that loop degrade to excluding the walked links.
export function descendantIds(playlists: PlaylistSummary[], playlistId: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const playlist of playlists) {
    if (playlist.parentId == null) continue;
    childrenOf.set(playlist.parentId, [...(childrenOf.get(playlist.parentId) ?? []), playlist.id]);
  }
  const descendants = new Set<string>();
  const queue = [playlistId];
  const visited = new Set<string>([playlistId]);
  while (queue.length > 0) {
    const current = queue.pop();
    if (current == null) break;
    for (const child of childrenOf.get(current) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      descendants.add(child);
      queue.push(child);
    }
  }
  return descendants;
}

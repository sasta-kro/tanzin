import type { PlaylistSummary } from '../api/client/types.gen';
import type { LibrarySortMode } from './viewPrefs';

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

// The time an updatedAt field stands for. An unparseable stamp counts as
// the epoch, so a malformed field can never throw inside the comparator;
// such siblings sort together and keep the reported list order.
function updatedTime(iso: string): number {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? 0 : time;
}

// Orders roots and every nested sibling group for one Library sort choice.
// 'default' keeps the server-reported order untouched, so existing
// installs see no change. 'name' compares with the listener's locale
// collation so names sort the way the interface language reads. Equal
// keys keep the reported list order at every level: Array#sort is stable
// and no secondary key invents an order the library does not carry.
export function sortPlaylistTree(
  roots: PlaylistBranch[],
  sort: LibrarySortMode,
  locale: string,
): PlaylistBranch[] {
  if (sort === 'default') return roots;
  const collator = new Intl.Collator(locale);
  const compareSiblings = (a: PlaylistBranch, b: PlaylistBranch): number => {
    if (sort === 'name') return collator.compare(a.playlist.name, b.playlist.name);
    return updatedTime(b.playlist.updatedAt) - updatedTime(a.playlist.updatedAt);
  };
  const sortLevel = (branches: PlaylistBranch[]): PlaylistBranch[] =>
    branches
      .map((branch) => ({ ...branch, children: sortLevel(branch.children) }))
      .sort(compareSiblings);
  return sortLevel(roots);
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

export interface PlaylistNameMatch {
  playlist: PlaylistSummary;
  // Root-first chain of ancestors between the library root and the
  // match's direct parent, so similarly named lists stay distinguishable.
  ancestors: PlaylistSummary[];
}

// Finds the playlists whose name carries the query as a case-insensitive
// substring, keeping the list order. A blank or whitespace-only query
// answers null so the caller keeps the plain hierarchy view instead of an
// effectively unfiltered result. A parent missing from the list truncates
// the ancestor chain without dropping the match, matching the hierarchy's
// root fallback for stale links.
export function matchPlaylistsByName(playlists: PlaylistSummary[], query: string): PlaylistNameMatch[] | null {
  const needle = query.trim().normalize('NFC').toLowerCase();
  if (needle.length === 0) return null;
  const byId = new Map(playlists.map((playlist) => [playlist.id, playlist]));
  const matches: PlaylistNameMatch[] = [];
  for (const playlist of playlists) {
    if (!playlist.name.normalize('NFC').toLowerCase().includes(needle)) continue;
    matches.push({ playlist, ancestors: ancestorChain(playlist, byId) });
  }
  return matches;
}

// The root-first chain of parents that still resolve in the list. A
// visited set degrades stale looping links the same way the tree walk does.
function ancestorChain(playlist: PlaylistSummary, byId: Map<string, PlaylistSummary>): PlaylistSummary[] {
  const chain: PlaylistSummary[] = [];
  const visited = new Set<string>([playlist.id]);
  let parentId = playlist.parentId;
  while (parentId != null && !visited.has(parentId)) {
    const parent = byId.get(parentId);
    if (parent == null) break;
    visited.add(parent.id);
    chain.push(parent);
    parentId = parent.parentId;
  }
  return chain.reverse();
}

// The ancestor chain of one playlist inside the given list, for callers
// that label a single destination (the add-to-playlist chooser) instead of
// filtering the whole list.
export function playlistAncestorChain(playlists: PlaylistSummary[], playlist: PlaylistSummary): PlaylistSummary[] {
  const byId = new Map(playlists.map((entry) => [entry.id, entry]));
  return ancestorChain(playlist, byId);
}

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

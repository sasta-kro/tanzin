import { player } from '../player/controller';
import { playerStore } from '../player/store';
import type { TrackMeta } from '../player/queue';

// Selection playback starts one resolved list with an explicit order mode
// instead of toggling shuffle: Play keeps the resolved order even when a
// previous queue left shuffle on, and Shuffle picks a random start and keeps
// the queue shuffled even when shuffle was already on. Duplicates stay
// distinct rows because the list is handed to the queue unchanged.

export function playSelectionInOrder(tracks: TrackMeta[]): void {
  if (tracks.length === 0) return;
  // Turning shuffle off first restores natural order for the outgoing queue;
  // the fresh list below then plays in its resolved order from the start.
  if (playerStore.getState().queue.shuffle) {
    player.toggleShuffle();
  }
  player.playTrackList(tracks, 0);
}

export function playSelectionShuffled(tracks: TrackMeta[]): void {
  if (tracks.length === 0) return;
  const startIndex = Math.floor(Math.random() * tracks.length);
  player.playTrackList(tracks, startIndex);
  // With shuffle already on, the fresh list above started at the random
  // entry with the rest shuffled; otherwise the toggle reshuffles around it.
  if (!playerStore.getState().queue.shuffle) {
    player.toggleShuffle();
  }
}

import { create } from 'zustand';
import { emptyQueue, type QueueState } from './queue';

export type PlaybackStatus = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'error';

export interface PlayerUiState {
  queue: QueueState;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  error: string | null;
}

// Media facts live here; the controller owns the single audio element and
// writes state transitions. Components read through selectors and act only
// through controller methods, so no view creates its own player.
export const initialPlayerState: PlayerUiState = {
  queue: emptyQueue(),
  status: 'idle',
  positionMs: 0,
  durationMs: 0,
  volume: 1,
  muted: false,
  error: null,
};

export const playerStore = create<PlayerUiState>(() => initialPlayerState);

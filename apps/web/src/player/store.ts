import { create } from 'zustand';
import { emptyQueue, type QueueState } from './queue';
import { loadQualityPreference, type QualityMode } from './quality';

export type PlaybackStatus = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'error';

export interface PlayerUiState {
  queue: QueueState;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  // Player error message code (a translation key under player.*), stored
  // instead of prose so the rendered message follows the active language.
  error: string | null;
  // The device quality mode. The controller reads it for every media request
  // and reloads the playing track when it changes.
  quality: QualityMode;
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
  quality: loadQualityPreference(),
};

export const playerStore = create<PlayerUiState>(() => initialPlayerState);

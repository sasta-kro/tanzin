import { create } from 'zustand';
import { emptyQueue, type QueueState } from './queue';
import { loadQualityPreference, type QualityMode } from './quality';
import type { HandoffState, LinkMode, PeerPlaybackSummary } from './tabLink';

export type PlaybackStatus = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'error';

export interface TabLinkUiState {
  // Cross-tab coordination is dormant until an account binds and the
  // browser offers the discovery primitive.
  active: boolean;
  // A safe audio handoff between tabs needs the Web Locks API. Peers can
  // be detectable while a handoff stays impossible, which the prompt must
  // state instead of offering linked playback.
  safeHandoff: boolean;
  mode: LinkMode;
  // The new-tab playback choice is pending and peers answered discovery.
  prompt: boolean;
  peers: PeerPlaybackSummary[];
  handoff: HandoffState;
  // A linked peer is currently producing the shared audio.
  remoteAudio: boolean;
}

function initialLinkState(): TabLinkUiState {
  return {
    active: false,
    safeHandoff: false,
    mode: 'unresolved',
    prompt: false,
    peers: [],
    handoff: 'idle',
    remoteAudio: false,
  };
}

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
  // Cross-tab playback coordination state; the controller writes it and
  // the shell renders the prompt and follower hints from it.
  link: TabLinkUiState;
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
  link: initialLinkState(),
};

export const initialTabLinkState = initialLinkState;

export const playerStore = create<PlayerUiState>(() => initialPlayerState);

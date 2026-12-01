// Pure preload policy. The buffered one-track preloader is bound to the
// exact device context it was decided under, so a changed quality mode, a
// changed capability set or a changed account can never promote a buffer
// decided under different rules, and reduced-data signals suppress it
// outright.

import type { QueueState } from './queue';
import type { QualityMode } from './quality';

export interface PreloadContext {
  quality: QualityMode;
  // The capability hint the delivery decision was made with.
  accept: string;
  accountId: string | null;
  // Browser reduced-data request, e.g. navigator.connection.saveData.
  saveData: boolean;
}

export interface PreloadBinding {
  uid: string;
  quality: QualityMode;
  accept: string;
  accountId: string;
}

// The likely next entry under the current repeat and play order, or null
// when nothing may be buffered ahead. Repeat one replays the current entry,
// so nothing is buffered for it.
export function preloadCandidateUid(queue: QueueState): string | null {
  if (queue.currentUid == null) return null;
  if (queue.repeat === 'one') return null;
  const index = queue.order.indexOf(queue.currentUid);
  if (index === -1) return null;
  if (index < queue.order.length - 1) return queue.order[index + 1];
  if (queue.repeat === 'all' && queue.order.length > 0) return queue.order[0];
  return null;
}

// Preloading is suppressed for reduced-data listening: the Data saver mode
// and the browser's own reduced-data request both keep the network quiet,
// and a signed-out session has nothing authorized to buffer.
export function preloadSuppressed(context: PreloadContext): boolean {
  if (context.accountId == null) return true;
  if (context.quality === 'datasaver') return true;
  if (context.saveData) return true;
  return false;
}

// A binding stays valid only for the exact context it was decided under.
// The same next UID with a changed quality mode or capability set is stale
// and must be re-decided, never promoted.
export function bindingValid(binding: PreloadBinding, context: PreloadContext, uid: string): boolean {
  return (
    binding.uid === uid &&
    binding.quality === context.quality &&
    binding.accept === context.accept &&
    binding.accountId === context.accountId
  );
}

export function bindCandidate(uid: string, context: PreloadContext): PreloadBinding {
  return {
    uid,
    quality: context.quality,
    accept: context.accept,
    accountId: context.accountId ?? '',
  };
}

// carryPlaybackElementState copies the listener's audio output state onto
// the promoted element, so advancing to a buffered entry never resets
// volume or mute to native defaults.
export function carryPlaybackElementState(
  target: HTMLAudioElement,
  source: HTMLAudioElement | null,
  volume: number,
  muted: boolean,
): void {
  if (source != null) {
    target.volume = source.volume;
    target.muted = source.muted;
    return;
  }
  target.volume = volume;
  target.muted = muted;
}

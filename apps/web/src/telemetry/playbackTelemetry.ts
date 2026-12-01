// Coarse browser playback telemetry. The module listens to the single audio
// element's media events and the player store, aggregates startup latency,
// buffering stalls, playback errors, the device quality mode and the delivery
// kind of the current stream, and posts one small batch to the API
// periodically. Reports carry no identifiers: no track names or IDs, no
// account or session identifiers, no URL queries, no lyrics. Failures are
// dropped silently, because telemetry must never surface in the player.

import { playerStore } from '../player/store';
import type { QualityMode } from '../player/quality';
import { getTrackMediaInfo, reportPlaybackTelemetry } from '../api';
import { supportedSourceFormats } from '../player/capabilities';

export type PlaybackErrorCategory = 'network' | 'decode' | 'unsupported' | 'source' | 'aborted';
export type DeliveryKind = 'direct' | 'converted';
export type ConnectionKind = 'slow-2g' | '2g' | '3g' | '4g' | 'unknown';

const FLUSH_INTERVAL_MS = 30_000;
const MAX_PENDING_ERRORS = 8;
const MAX_STALLS_PER_BATCH = 100;

// The pending aggregate since the last delivered report.
export interface TelemetryAccumulator {
  quality: QualityMode;
  delivery: DeliveryKind | null;
  connectionKind: ConnectionKind;
  startupMs: number | null;
  stalls: number;
  stallMs: number;
  errors: Map<PlaybackErrorCategory, number>;
}

export function emptyAccumulator(quality: QualityMode): TelemetryAccumulator {
  return {
    quality,
    delivery: null,
    connectionKind: connectionKind(),
    startupMs: null,
    stalls: 0,
    stallMs: 0,
    errors: new Map(),
  };
}

// Coarse effective connection class from the Network Information API, when
// the browser exposes it. The value is a closed enum, never a raw string.
export function connectionKind(): ConnectionKind {
  const connection = (navigator as { connection?: { effectiveType?: string } }).connection;
  switch (connection?.effectiveType) {
    case 'slow-2g':
      return 'slow-2g';
    case '2g':
      return '2g';
    case '3g':
      return '3g';
    case '4g':
      return '4g';
    default:
      return 'unknown';
  }
}

// Maps a MediaError code to the bounded category the contract accepts.
export function errorCategory(code: number | undefined): PlaybackErrorCategory {
  switch (code) {
    case 1:
      return 'aborted';
    case 2:
      return 'network';
    case 3:
      return 'decode';
    case 4:
      return 'unsupported';
    default:
      return 'source';
  }
}

// The collector owns aggregation; the binder owns browser wiring. Splitting
// them keeps the aggregation testable without a document.
export class PlaybackTelemetryCollector {
  private accumulator: TelemetryAccumulator;
  private playStartedAt: number | null = null;
  private stallStartedAt: number | null = null;
  // The last error category recorded without a delivery, kept for tests.
  lastErrorCategory: PlaybackErrorCategory | null = null;

  constructor(quality: QualityMode) {
    this.accumulator = emptyAccumulator(quality);
  }

  qualityChanged(quality: QualityMode): void {
    // A quality switch starts a fresh aggregate: the startup sample and stall
    // counts belong to the mode that produced them.
    this.accumulator = emptyAccumulator(quality);
    this.playStartedAt = null;
    this.stallStartedAt = null;
  }

  playAction(): void {
    this.playStartedAt = performance.now();
  }

  playing(): void {
    if (this.playStartedAt != null) {
      const elapsed = performance.now() - this.playStartedAt;
      if (elapsed >= 0 && elapsed <= 60_000) this.accumulator.startupMs = Math.round(elapsed);
      this.playStartedAt = null;
    }
    this.stallEnded();
  }

  waiting(): void {
    if (this.stallStartedAt == null) this.stallStartedAt = performance.now();
  }

  stallEnded(): void {
    if (this.stallStartedAt == null) return;
    const elapsed = performance.now() - this.stallStartedAt;
    this.stallStartedAt = null;
    if (elapsed > 0 && this.accumulator.stallMs + elapsed <= 600_000) {
      this.accumulator.stallMs += Math.round(elapsed);
    }
    if (this.accumulator.stalls < MAX_STALLS_PER_BATCH) this.accumulator.stalls += 1;
  }

  playbackError(category: PlaybackErrorCategory): void {
    this.lastErrorCategory = category;
    if (this.accumulator.errors.size >= MAX_PENDING_ERRORS && !this.accumulator.errors.has(category)) return;
    this.accumulator.errors.set(category, (this.accumulator.errors.get(category) ?? 0) + 1);
    this.stallEnded();
  }

  deliveryResolved(kind: DeliveryKind): void {
    this.accumulator.delivery = kind;
  }

  // Builds the wire payload and resets the aggregate. Returns null when
  // nothing was observed since the previous report.
  takePayload(quality: QualityMode): Record<string, unknown> | null {
    const pending = this.accumulator;
    if (
      pending.startupMs == null &&
      pending.stalls === 0 &&
      pending.errors.size === 0 &&
      pending.delivery == null
    ) {
      return null;
    }
    const payload: Record<string, unknown> = { quality };
    if (pending.delivery != null) payload.delivery = pending.delivery;
    if (pending.connectionKind !== 'unknown') payload.connectionKind = pending.connectionKind;
    if (pending.startupMs != null) payload.startupMs = pending.startupMs;
    if (pending.stalls > 0) {
      payload.stalls = pending.stalls;
      payload.stallMs = pending.stallMs;
    }
    if (pending.errors.size > 0) {
      payload.errors = [...pending.errors.entries()].map(([category, count]) => ({ category, count }));
    }
    this.accumulator = emptyAccumulator(quality);
    this.playStartedAt = null;
    this.stallStartedAt = null;
    return payload;
  }
}

// Binds capture-phase media listeners on the document. Media events do not
// bubble, but they do capture, so the listeners survive the controller
// swapping audio elements without the telemetry module holding element
// references. Only events from the active player element count: the
// controller's detached preloader must never register as playback.
export function startPlaybackTelemetry(player: {
  ensureAudio: () => HTMLAudioElement;
  getAudioForInspection: () => HTMLAudioElement | null;
}): () => void {
  if (typeof document === 'undefined') return () => {};

  const collector = new PlaybackTelemetryCollector(playerStore.getState().quality);
  let deliveryProbe = new AbortController();

  const activeElement = (target: EventTarget | null): HTMLAudioElement | null => {
    const element = player.getAudioForInspection();
    if (target instanceof HTMLAudioElement && element != null && target === element) return target;
    return null;
  };

  // The delivery kind of the playing track comes from the same delivery
  // decision endpoint the conversion badge uses. One probe per playback
  // start, aborted when playback moves on.
  const probeDelivery = (trackId: string, quality: QualityMode): void => {
    deliveryProbe.abort();
    deliveryProbe = new AbortController();
    const signal = deliveryProbe.signal;
    void getTrackMediaInfo({
      path: { id: trackId },
      query: { quality, ...(supportedSourceFormats().length > 0 ? { accept: supportedSourceFormats() } : {}) },
      signal,
    })
      .then(({ data }) => {
        if (!signal.aborted && data != null) {
          collector.deliveryResolved(data.delivery === 'direct' ? 'direct' : 'converted');
        }
      })
      .catch(() => {
        // Delivery classification is best effort.
      });
  };

  const onCapture = (event: Event) => {
    const element = activeElement(event.target);
    if (element == null) return;
    const { status } = playerStore.getState();
    switch (event.type) {
      case 'play':
        collector.playAction();
        break;
      case 'playing': {
        collector.playing();
        const state = playerStore.getState();
        const entry = state.queue.entries.find((candidate) => candidate.uid === state.queue.currentUid);
        if (entry != null) probeDelivery(entry.track.id, state.quality);
        break;
      }
      case 'waiting':
        if (status === 'playing' || status === 'buffering') collector.waiting();
        break;
      case 'pause':
      case 'ended':
        collector.stallEnded();
        break;
      case 'error': {
        const mediaError = element.error;
        collector.playbackError(errorCategory(mediaError?.code));
        break;
      }
      default:
        break;
    }
  };

  const mediaEvents = ['play', 'playing', 'waiting', 'pause', 'ended', 'error'];
  for (const type of mediaEvents) {
    document.addEventListener(type, onCapture, true);
  }

  let previousQuality = playerStore.getState().quality;
  const unsubscribeStore = playerStore.subscribe((state) => {
    if (state.quality !== previousQuality) {
      collector.qualityChanged(state.quality);
      previousQuality = state.quality;
    }
  });

  const send = (payload: Record<string, unknown>) => {
    void reportPlaybackTelemetry({ body: payload as never })
      .then(() => {})
      .catch(() => {
        // Telemetry delivery is best effort; nothing retries.
      });
  };

  const flush = () => {
    const payload = collector.takePayload(playerStore.getState().quality);
    if (payload != null) send(payload);
  };

  const interval = window.setInterval(flush, FLUSH_INTERVAL_MS);
  const onHidden = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', onHidden);

  player.ensureAudio();

  return () => {
    for (const type of mediaEvents) {
      document.removeEventListener(type, onCapture, true);
    }
    unsubscribeStore();
    deliveryProbe.abort();
    window.clearInterval(interval);
    document.removeEventListener('visibilitychange', onHidden);
  };
}

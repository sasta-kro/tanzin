// Collector aggregation tests plus a jsdom wiring test that drives the real
// capture-phase listeners and asserts the exact wire payload the API accepts.
// No track names, identifiers, queries or lyrics may appear in a report.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaybackTelemetryCollector, errorCategory, startPlaybackTelemetry } from './playbackTelemetry';
import { playerStore } from '../player/store';
import { reportPlaybackTelemetry } from '../api';

vi.mock('../api', () => ({
  getTrackMediaInfo: vi.fn().mockResolvedValue({ data: { delivery: 'converted' }, error: undefined }),
  reportPlaybackTelemetry: vi.fn().mockResolvedValue({ data: undefined, error: undefined }),
}));

describe('PlaybackTelemetryCollector', () => {
  it('records startup latency between play action and audible playback', () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_620);
    const collector = new PlaybackTelemetryCollector('original');
    collector.playAction();
    collector.playing();
    const payload = collector.takePayload('original');
    expect(payload).toEqual({ quality: 'original', startupMs: 620 });
  });

  it('aggregates stall counts and durations', () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1_100)
      .mockReturnValueOnce(5_000)
      .mockReturnValueOnce(5_400);
    const collector = new PlaybackTelemetryCollector('standard');
    collector.waiting();
    collector.playing();
    collector.waiting();
    collector.playing();
    const payload = collector.takePayload('standard');
    expect(payload).toMatchObject({ quality: 'standard', stalls: 2, stallMs: 1500 });
  });

  it('maps media error codes to bounded categories and caps error kinds', () => {
    expect(errorCategory(1)).toBe('aborted');
    expect(errorCategory(2)).toBe('network');
    expect(errorCategory(3)).toBe('decode');
    expect(errorCategory(4)).toBe('unsupported');
    expect(errorCategory(undefined)).toBe('source');

    const collector = new PlaybackTelemetryCollector('datasaver');
    for (const code of [1, 2, 3, 4, 1, 2, 3, 4, 1, 2]) collector.playbackError(errorCategory(code));
    const payload = collector.takePayload('datasaver') as { errors: { category: string; count: number }[] };
    expect(payload.errors).toHaveLength(4);
    const aborted = payload.errors.find((entry) => entry.category === 'aborted');
    expect(aborted?.count).toBe(3);
  });

  it('resets the aggregate when the quality mode changes', () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(900);
    const collector = new PlaybackTelemetryCollector('original');
    collector.playAction();
    collector.playing();
    collector.qualityChanged('datasaver');
    const payload = collector.takePayload('datasaver');
    // The startup sample belonged to the previous mode and was dropped.
    expect(payload).toBeNull();
  });

  it('carries no identifiers in any payload field', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const collector = new PlaybackTelemetryCollector('original');
    collector.playAction();
    collector.playing();
    collector.waiting();
    collector.playing();
    collector.playbackError('network');
    collector.deliveryResolved('direct');
    const payload = collector.takePayload('original') as Record<string, unknown>;
    const serialized = JSON.stringify(payload);
    for (const forbidden of ['trackId', 'trackName', 'userId', 'sessionId', 'query', 'lyrics', 'occurrence']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(payload.quality).toBe('original');
    expect(payload.delivery).toBe('direct');
  });
});

describe('startPlaybackTelemetry wiring', () => {
  let audio: HTMLAudioElement;
  let cleanup: (() => void) | null = null;

  const playerStub = () => ({
    ensureAudio: () => audio,
    getAudioForInspection: () => audio,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    audio = document.createElement('audio');
    document.body.appendChild(audio);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    audio.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function dispatch(type: string): void {
    audio.dispatchEvent(new Event(type));
  }

  it('sends the aggregate through the API client after a flush cycle', async () => {
    cleanup = startPlaybackTelemetry(playerStub());
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(850);

    dispatch('play');
    dispatch('playing');
    playerStore.setState({ status: 'playing' });
    dispatch('waiting');
    dispatch('playing');
    dispatch('error');

    // The interval flush fires on the next timer; nothing else sends.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(reportPlaybackTelemetry).toHaveBeenCalled();
    const body = vi.mocked(reportPlaybackTelemetry).mock.calls[0][0].body as Record<string, unknown>;
    expect(body.quality).toBe('original');
    expect(body.startupMs).toBe(850);
    expect(body.stalls).toBe(1);
    expect(body.errors).toEqual([{ category: 'source', count: 1 }]);
  });

  it('ignores media events from the detached preloader element', async () => {
    cleanup = startPlaybackTelemetry(playerStub());
    const preloader = document.createElement('audio');
    preloader.setAttribute('data-testid', 'audio-preload');
    document.body.appendChild(preloader);

    preloader.dispatchEvent(new Event('play'));
    preloader.dispatchEvent(new Event('playing'));

    await vi.advanceTimersByTimeAsync(31_000);
    expect(reportPlaybackTelemetry).not.toHaveBeenCalled();
    preloader.remove();
  });

  it('stops sending after cleanup', async () => {
    cleanup = startPlaybackTelemetry(playerStub());
    vi.spyOn(performance, 'now').mockReturnValue(10);
    dispatch('play');
    dispatch('playing');
    cleanup?.();
    cleanup = null;

    await vi.advanceTimersByTimeAsync(31_000);
    expect(reportPlaybackTelemetry).not.toHaveBeenCalled();
    // Player store changes after cleanup must not throw.
    playerStore.setState({ quality: 'datasaver' });
  });
});

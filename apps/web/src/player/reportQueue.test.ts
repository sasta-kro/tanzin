import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportQueue, retryDelayMs, RETRY_MAX_ATTEMPTS, type QueuedReport, type ReportOutcome } from './reportQueue';

function report(occurrenceId: string, accountId = 'acct-1'): QueuedReport {
  return { occurrenceId, trackId: 'tr-1', accountId, listenedMs: 9000 };
}

function deferredSend() {
  const pending: Array<{ report: QueuedReport; resolve: (outcome: ReportOutcome) => void }> = [];
  const send = vi.fn((report: QueuedReport) =>
    new Promise<ReportOutcome>((resolve) => {
      pending.push({ report, resolve });
    }),
  );
  const settle = (outcome: ReportOutcome) => {
    const entry = pending.shift();
    expect(entry).toBeDefined();
    entry?.resolve(outcome);
  };
  return { send, pending, settle };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('retryDelayMs', () => {
  it('backs off exponentially and caps the delay', () => {
    expect(retryDelayMs(1)).toBe(5000);
    expect(retryDelayMs(2)).toBe(10000);
    expect(retryDelayMs(3)).toBe(20000);
    expect(retryDelayMs(4)).toBe(30000);
    expect(retryDelayMs(9)).toBe(30000);
  });
});

describe('ReportQueue', () => {
  it('delivers accepted and rejected reports once and removes them', async () => {
    const { send, settle } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1'));
    queue.enqueue(report('occ-2'));

    const flush = queue.flush();
    // Sends happen one at a time inside the pass.
    expect(send).toHaveBeenCalledTimes(1);
    settle('accepted');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    settle('rejected');
    await flush;
    expect(queue.pendingCount()).toBe(0);
  });

  it('ignores repeat enqueues of the same occurrence', () => {
    const { send } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1'));
    queue.enqueue(report('occ-1'));
    expect(queue.pendingCount()).toBe(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('retries rate-limited reports with bounded backoff and drops after the attempt bound', async () => {
    const { send, settle } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1'));

    const flush = queue.flush();
    settle('retry');
    await flush;
    expect(queue.pendingCount()).toBe(1);
    expect(queue.hasRetryTimer()).toBe(true);

    // Each retry waits for its backoff window, increments the attempt
    // count and keeps the same occurrence identifier for idempotent
    // delivery.
    for (let attempt = 1; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
      await vi.advanceTimersByTimeAsync(31000);
      expect(send).toHaveBeenCalledTimes(attempt + 1);
      const flushAgain = queue.flush();
      settle('retry');
      await flushAgain;
    }
    expect(queue.pendingCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(RETRY_MAX_ATTEMPTS);
  });

  it('sends one flush at a time and stamps the originating account into every report', async () => {
    const { send, settle } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1', 'acct-9'));

    const first = queue.flush();
    const second = queue.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].accountId).toBe('acct-9');
    settle('accepted');
    await first;
    await second;
    expect(queue.pendingCount()).toBe(0);
  });

  it('discards a stale completion when the queue is reset mid-flight', async () => {
    const { send, settle } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-old', 'acct-old'));

    const flush = queue.flush();
    expect(send).toHaveBeenCalledTimes(1);

    // The account changes while the report is in flight: the queue resets
    // and a new account's report arrives.
    queue.reset();
    queue.enqueue(report('occ-new', 'acct-new'));

    // The old request completes after the reset. It must not consume the
    // new account's item and must not be delivered.
    settle('accepted');
    await flush;
    expect(queue.pendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ occurrenceId: 'occ-new', accountId: 'acct-new' });
    settle('accepted');
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.pendingCount()).toBe(0);
  });

  it('aborts a flush pass entirely when a reset lands between sends', async () => {
    const { send, settle } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1', 'acct-old'));
    queue.enqueue(report('occ-2', 'acct-old'));

    const flush = queue.flush();
    settle('accepted');
    // The reset lands after the first send resolved but before the pass
    // reaches the second item: the whole queue is gone.
    queue.reset();
    await flush;
    expect(queue.pendingCount()).toBe(0);
  });

  it('keeps the timer canceled after a reset', () => {
    const { send } = deferredSend();
    const queue = new ReportQueue(send);
    queue.enqueue(report('occ-1'));
    queue.reset();
    expect(queue.pendingCount()).toBe(0);
    expect(queue.hasRetryTimer()).toBe(false);
  });
});

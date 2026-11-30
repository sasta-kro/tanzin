// Delivery queue for qualified play reports. Every queued report carries
// the Tanzin account it was created under; the controller drops items
// whose account no longer matches the bound identity and the server
// refuses reports whose account does not match the session, so a report
// can never land in another listener's history after an account switch or
// a cross-tab sign-in on a shared cookie.
//
// A reset (account change) bumps the generation and clears the queue. An
// in-flight flush pass captures the generation before awaiting its send
// and aborts without touching the queue when the generation moved, so a
// completing request can never consume a newer account's item. Retries
// back off exponentially with a cap and a bounded attempt count; every
// retry reuses the occurrence identifier, which keeps the delivery
// idempotent server-side.

export type ReportOutcome = 'accepted' | 'rejected' | 'retry';

export interface QueuedReport {
  occurrenceId: string;
  trackId: string;
  accountId: string;
  listenedMs: number;
}

interface QueueEntry extends QueuedReport {
  attempts: number;
  retryAt: number;
}

export const RETRY_BASE_MS = 5000;
export const RETRY_MAX_MS = 30000;
export const RETRY_MAX_ATTEMPTS = 10;

// Exponential backoff with a cap: 5s, 10s, 20s, then 30s.
export function retryDelayMs(attempts: number): number {
  const delay = RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(delay, RETRY_MAX_MS);
}

export class ReportQueue {
  private entries: QueueEntry[] = [];
  private generation = 0;
  private flushing = false;
  private timerHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(private send: (report: QueuedReport) => Promise<ReportOutcome>) {}

  // Enqueues one report. A repeat enqueue for the same occurrence is
  // ignored; the queue is also guarded by the reported flag on the
  // accumulator, so this is belt and braces.
  enqueue(report: QueuedReport): void {
    if (this.entries.some((entry) => entry.occurrenceId === report.occurrenceId)) {
      return;
    }
    this.entries.push({ ...report, attempts: 0, retryAt: 0 });
  }

  // Drops every pending report and invalidates in-flight flush passes.
  // Called on account changes so one listener's reports can never be
  // delivered under another account.
  reset(): void {
    this.generation += 1;
    this.entries = [];
    if (this.timerHandle != null) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }

  pendingCount(): number {
    return this.entries.length;
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    const generation = this.generation;
    try {
      let index = 0;
      while (index < this.entries.length) {
        const entry = this.entries[index];
        if (entry.retryAt > Date.now()) {
          index += 1;
          continue;
        }
        const outcome = await this.send({
          occurrenceId: entry.occurrenceId,
          trackId: entry.trackId,
          accountId: entry.accountId,
          listenedMs: entry.listenedMs,
        });
        // A reset during the request invalidates this pass entirely: the
        // queue may now belong to a different account, and the completed
        // item belongs to the old one.
        if (generation !== this.generation) return;
        // Identity guard for safety against future reordering: only
        // remove the entry that was actually sent.
        if (this.entries[index] !== entry) {
          index += 1;
          continue;
        }
        if (outcome === 'accepted' || outcome === 'rejected') {
          this.entries.splice(index, 1);
        } else {
          entry.attempts += 1;
          if (entry.attempts >= RETRY_MAX_ATTEMPTS) {
            // Bounded retries: a report that keeps failing transiently is
            // dropped rather than looping forever. The server dedup by
            // occurrence identifier means a later re-report of the same
            // occurrence stays idempotent.
            this.entries.splice(index, 1);
          } else {
            entry.retryAt = Date.now() + retryDelayMs(entry.attempts);
            index += 1;
          }
        }
      }
    } finally {
      this.flushing = false;
      this.scheduleRetryTimer();
    }
  }

  // Arms one timer for the earliest pending retry. Playing and visibility
  // changes call flush directly; the timer covers quiet periods.
  private scheduleRetryTimer(): void {
    if (this.entries.length === 0 || this.timerHandle != null) return;
    const now = Date.now();
    const earliest = Math.min(...this.entries.map((entry) => (entry.retryAt > 0 ? entry.retryAt : now)));
    const delay = Math.max(0, earliest - now);
    this.timerHandle = setTimeout(() => {
      this.timerHandle = null;
      void this.flush();
    }, delay);
  }

  // Test hook: the timer handle exists while a retry is scheduled.
  hasRetryTimer(): boolean {
    return this.timerHandle != null;
  }
}

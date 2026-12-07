import type { Pool } from "@ca/db";
import type { Logger } from "@ca/server-kit";

/** Batches last_event_seq and last_event_at updates for each active run. */
export class ProgressTracker {
  private readonly pool: Pool;
  private readonly log: Logger;
  private readonly everyMs: number;
  private readonly dirty = new Map<string, number>();
  private readonly flushing = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private readonly onFlushError?: () => void;

  constructor(pool: Pool, log: Logger, everyMs: number, onFlushError?: () => void) {
    this.pool = pool;
    this.log = log;
    this.everyMs = everyMs;
    this.onFlushError = onFlushError;
  }

  get dirtyCount(): number {
    return this.dirty.size;
  }

  mark(runId: string, seq: number): void {
    this.dirty.set(runId, Math.max(this.dirty.get(runId) ?? 0, seq));
  }

  async flush(runId?: string): Promise<void> {
    if (runId !== undefined) {
      // A terminal transition must wait for a progress write already running on the interval.
      await this.flushing.get(runId);
      await this.flushRun(runId);
      return;
    }
    await Promise.allSettled([...this.dirty.keys()].map((id) => this.flushRun(id)));
  }

  start(): void {
    this.timer ??= setInterval(() => void this.flush(), this.everyMs).unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled(this.flushing.values());
    await this.flush();
  }

  private flushRun(runId: string): Promise<void> | undefined {
    const active = this.flushing.get(runId);
    if (active) return active;
    const seq = this.dirty.get(runId);
    if (seq === undefined) return;
    this.dirty.delete(runId);
    const write = this.pool
      .query(
        `UPDATE runs SET last_event_seq = GREATEST(last_event_seq, $2), last_event_at = now()
          WHERE id = $1 AND status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')`,
        [runId, seq],
      )
      .then(() => {})
      .catch((err: unknown) => {
        this.onFlushError?.();
        this.log.warn({ err, runId }, "progress update failed");
        this.mark(runId, seq);
        throw err;
      })
      .finally(() => this.flushing.delete(runId));
    this.flushing.set(runId, write);
    return write;
  }
}

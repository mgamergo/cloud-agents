import { performance } from "node:perf_hooks";

/**
 * Blocks side effects outside Postgres when too long has passed since a successful heartbeat. Uses a
 * monotonic clock: wall time can jump backwards (NTP), which would keep a closed fence open.
 */
export class SelfFence {
  private readonly selfFenceMs: number;
  private readonly now: () => number;
  private lastSuccess: number;

  constructor(selfFenceMs: number, now: () => number = () => performance.now()) {
    this.selfFenceMs = selfFenceMs;
    this.now = now;
    this.lastSuccess = now();
  }

  /** The current reading of the fence's clock. Take it BEFORE sending a heartbeat. */
  stamp(): number {
    return this.now();
  }

  /**
   * Records a successful heartbeat that was sent at `sentAt`. The database extends the lease when it runs
   * the renewal, which can be long before the reply arrives; counting from the send time keeps the fence
   * from outliving the lease when a reply is slow.
   */
  heartbeatSucceeded(sentAt: number = this.now()): void {
    this.lastSuccess = Math.max(this.lastSuccess, sentAt);
  }

  /** Whether the worker may act outside Postgres. */
  canAct(): boolean {
    return this.now() - this.lastSuccess < this.selfFenceMs;
  }
}

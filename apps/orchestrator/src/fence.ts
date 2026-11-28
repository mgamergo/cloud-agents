/** Blocks external side effects when too much time has passed since a successful heartbeat. */
export class SelfFence {
  private readonly selfFenceMs: number;
  private readonly now: () => number;
  private lastSuccess: number;

  constructor(selfFenceMs: number, now: () => number = Date.now) {
    this.selfFenceMs = selfFenceMs;
    this.now = now;
    this.lastSuccess = now();
  }

  /** Restores the heartbeat window. */
  heartbeatSucceeded(): void {
    this.lastSuccess = this.now();
  }

  /** Reports whether the worker can act outside Postgres. */
  canAct(): boolean {
    return this.now() - this.lastSuccess < this.selfFenceMs;
  }
}

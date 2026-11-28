import type { RunEvent, RunEventDraft, SandboxToGateway } from "@ca/contracts";

const MAX_UNACKED = 5_000;

export type EmitterOptions = {
  runId: string;
  /** Best effort: may drop the message while disconnected. Unacked events are resent after reconnecting. */
  send: (msg: SandboxToGateway) => void;
  /** Receives every persistable event, in order, for the transcript artifact. */
  record?: (ev: RunEvent) => void;
  now?: () => Date;
};

/**
 * The adapter is the only writer of a run's event stream, so a plain in-memory counter is a correct
 * sequence: no coordination needed (the single-writer principle).
 *
 * Delivery is at-least-once. Persistable events stay in `unacked` until the gateway acks them (which it
 * does only after Redis has them), and are resent after every reconnect. Duplicates are harmless because
 * everything downstream is keyed by (runId, seq). Ephemeral deltas are fire-and-forget: the complete
 * message follows anyway.
 */
export class Emitter {
  private seq = 0;
  private readonly unacked = new Map<number, RunEvent>(); // insertion order = seq order
  private readonly waiters = new Set<() => void>();
  private readonly opts: EmitterOptions;

  constructor(opts: EmitterOptions) {
    this.opts = opts;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get pending(): number {
    return this.unacked.size;
  }

  emit = (draft: RunEventDraft): RunEvent => {
    const ev = {
      ...draft,
      runId: this.opts.runId,
      seq: ++this.seq,
      ts: (this.opts.now?.() ?? new Date()).toISOString(),
    } as RunEvent;
    if (!ev.ephemeral) {
      this.unacked.set(ev.seq, ev);
      this.opts.record?.(ev);
    }
    this.opts.send({ type: "event", event: ev });
    return ev;
  };

  /** Everything at or below `upTo` is safely stored; forget it. */
  ack(upTo: number): void {
    for (const s of this.unacked.keys()) {
      if (s > upTo) break;
      this.unacked.delete(s);
    }
    this.wake();
  }

  /**
   * Called on every (re)connect with the highest seq the gateway already has. If this adapter process
   * restarted, its counter starts again above that, so new events never reuse an old seq.
   */
  resume(ackedUpTo: number): void {
    this.seq = Math.max(this.seq, ackedUpTo);
    this.ack(ackedUpTo);
    for (const ev of this.unacked.values()) this.opts.send({ type: "event", event: ev });
  }

  /** Waits while too many events are in flight. Called before each model request. */
  async backpressure(signal?: AbortSignal): Promise<void> {
    while (this.unacked.size > MAX_UNACKED && !signal?.aborted) await this.nextAck(signal);
  }

  /** Waits until every persistable event is acked, or the timeout passes. Returns whether it drained. */
  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.unacked.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await Promise.race([this.nextAck(), new Promise((r) => setTimeout(r, Math.min(left, 1000)))]);
    }
    return true;
  }

  private nextAck(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private wake() {
    for (const w of this.waiters) w();
  }
}

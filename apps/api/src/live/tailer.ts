import { setTimeout as delay } from "node:timers/promises";
import type { RunEvent } from "@ca/contracts";
import { keys, type Logger, lastStreamSeq, parseEntry, type Redis } from "@ca/server-kit";

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 5000;

/** Buffers live entries from registration until the viewer finishes replay. */
export interface TailSubscription {
  /** Loads and memoizes the replay backlog until the subscription flushes or closes. */
  backlog(): Promise<RunEvent[]>;
  flush(
    onEvent: (ev: RunEvent) => void,
    waitForDrain?: () => Promise<void> | undefined,
    history?: readonly RunEvent[],
  ): Promise<void>;
  close(): void;
}

type Sub = {
  after: number;
  buffer: Map<number, BufferedEvent>;
  bufferedBytes: number;
  deliver: ((ev: RunEvent) => void) | null;
  backlog?: Promise<RunEvent[]>;
  overflow(): void;
};

type BufferedEvent = { event: RunEvent; bytes: number };
type StreamRead = [key: string, entries: [id: string, fields: string[]][]][];

/** Runs one blocking Redis read for all watched runs. */
export class RunTailer {
  private readonly redis: Redis;
  private readonly backlogRedis: Redis;
  private readonly log: Logger;
  private readonly blockMs: number;
  private readonly subs = new Map<string, Set<Sub>>();
  private readonly cursors = new Map<string, string>();
  private running = false;
  private loop?: Promise<void>;
  private reading?: Promise<void>;

  constructor(redis: Redis, log: Logger, opts?: { blockMs?: number }) {
    this.redis = redis;
    this.backlogRedis = redis.duplicate({
      connectionName: "api-tailer-backlog",
      commandTimeout: READ_TIMEOUT_MS,
    });
    this.log = log;
    this.blockMs = opts?.blockMs ?? 1000;
  }

  watch(runId: string, after: number, onOverflow?: () => void): TailSubscription {
    const viewers = this.subs.get(runId) ?? new Set<Sub>();
    const sub: Sub = {
      after,
      buffer: new Map(),
      bufferedBytes: 0,
      deliver: null,
      overflow() {
        close();
        onOverflow?.();
      },
    };
    viewers.add(sub);
    this.subs.set(runId, viewers);

    const backlog = () => {
      if (sub.deliver || !viewers.has(sub)) return Promise.resolve([]);
      sub.backlog ??= this.loadBacklog(runId, viewers, after);
      return sub.backlog;
    };

    const close = () => {
      if (!viewers.delete(sub)) return;
      sub.buffer.clear();
      sub.bufferedBytes = 0;
      sub.backlog = undefined;
      sub.deliver = null;
      if (viewers.size === 0) {
        this.subs.delete(runId);
        this.cursors.delete(runId);
      }
    };

    return {
      backlog,
      async flush(onEvent, waitForDrain, history = []) {
        const events = await backlog();
        if (!viewers.has(sub)) return;
        sub.backlog = undefined;
        const merged = new Map<number, RunEvent>();
        for (const event of history) merged.set(event.seq, event);
        for (const event of events) merged.set(event.seq, event);
        do {
          const pending = sub.buffer;
          sub.buffer = new Map();
          for (const [seq, { event }] of pending) merged.set(seq, event);
          for (const event of [...merged.values()].sort((a, b) => a.seq - b.seq)) {
            if (!viewers.has(sub)) return;
            // Unsent entries in this batch count against the same budget as incoming entries.
            sub.bufferedBytes -= pending.get(event.seq)?.bytes ?? 0;
            if (event.seq <= sub.after) continue;
            sub.after = event.seq;
            onEvent(event);
            const drained = waitForDrain?.();
            if (drained) await drained;
          }
          merged.clear();
        } while (sub.buffer.size > 0);
        // New arrivals still buffer during a drain. The empty check and live switch happen together.
        if (viewers.has(sub)) sub.deliver = onEvent;
      },
      close,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.read();
  }

  get watchedRunCount(): number {
    return this.subs.size;
  }

  latestSeq(runId: string): Promise<number> {
    return lastStreamSeq(this.backlogRedis, runId);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.redis.disconnect();
    this.backlogRedis.disconnect();
    await this.loop;
  }

  private async loadBacklog(runId: string, viewers: Set<Sub>, after: number): Promise<RunEvent[]> {
    const entries = await this.backlogRedis.xrange(keys.runEvents(runId), "-", "+");
    // An in-flight XREAD may still hold entries that were trimmed before this snapshot.
    if (this.cursors.has(runId) && this.reading) {
      const timeout = new AbortController();
      try {
        await Promise.race([
          this.reading,
          delay(READ_TIMEOUT_MS, undefined, { signal: timeout.signal, ref: false }).then(() => {
            throw new Error("run tailer read timed out during replay");
          }),
        ]);
      } finally {
        timeout.abort();
      }
    }
    const observedTop = entries.at(-1)?.[0] ?? "0-0";
    const cursor = this.cursors.get(runId);
    // A cursor at or below what Redis returned can replay entries, but cannot skip new ones.
    if (
      this.subs.get(runId) === viewers &&
      (cursor === undefined || Number(observedTop.slice(0, -2)) < Number(cursor.slice(0, -2)))
    ) {
      this.cursors.set(runId, observedTop);
    }

    const events: RunEvent[] = [];
    for (const [, fields] of entries) {
      const ev = parseEntry(fields);
      if (ev && ev.seq > after) events.push(ev);
    }
    return events;
  }

  private async read(): Promise<void> {
    while (this.running) {
      if (this.cursors.size === 0) {
        await delay(100);
        continue;
      }

      const streams = new Map(
        Array.from(this.cursors, ([runId, cursor]) => [
          keys.runEvents(runId),
          { runId, cursor, viewers: this.subs.get(runId) },
        ]),
      );
      let endBatch = () => {};
      this.reading = new Promise<void>((resolve) => {
        endBatch = resolve;
      });
      let failed = false;
      try {
        const result: StreamRead | null = await this.redis.xread(
          "COUNT",
          500,
          "BLOCK",
          this.blockMs,
          "STREAMS",
          ...streams.keys(),
          ...Array.from(streams.values(), ({ cursor }) => cursor),
        );
        for (const [key, entries] of result ?? []) {
          const watched = streams.get(key);
          const lastId = entries.at(-1)?.[0];
          if (!watched?.viewers || !lastId) continue;
          const { runId, cursor, viewers } = watched;
          // A blocked read can finish after its viewers disconnected or its cursor was rewound.
          if (this.subs.get(runId) !== viewers || this.cursors.get(runId) !== cursor) continue;
          this.cursors.set(runId, lastId);
          for (const [, fields] of entries) {
            const ev = parseEntry(fields);
            if (!ev) continue;
            const entry = { event: ev, bytes: Buffer.byteLength(fields[fields.indexOf("data") + 1] ?? "") };
            for (const sub of viewers) {
              if (ev.seq <= sub.after) continue;
              if (sub.deliver) {
                sub.after = ev.seq;
                sub.deliver(ev);
              } else if (!sub.buffer.has(ev.seq)) {
                if (sub.bufferedBytes + entry.bytes > MAX_BUFFERED_BYTES) sub.overflow();
                else {
                  sub.buffer.set(ev.seq, entry);
                  sub.bufferedBytes += entry.bytes;
                }
              }
            }
          }
        }
      } catch (err) {
        if (!this.running) return;
        this.log.warn({ err }, "run tailer read failed");
        failed = true;
      } finally {
        this.reading = undefined;
        endBatch();
      }
      if (failed) await delay(500);
    }
  }
}

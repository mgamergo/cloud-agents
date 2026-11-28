import { setTimeout as delay } from "node:timers/promises";
import type { RunEvent } from "@ca/contracts";
import { keys, type Logger, parseEntry, type Redis } from "@ca/server-kit";

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Buffers live entries from registration until the viewer finishes replay. */
export interface TailSubscription {
  /** Loads and memoizes the replay backlog until the subscription flushes or closes. */
  backlog(): Promise<RunEvent[]>;
  flush(onEvent: (ev: RunEvent) => void, waitForDrain?: () => Promise<void> | undefined): Promise<void>;
  close(): void;
}

type Sub = {
  after: number;
  buffer: Set<BufferedEvent>;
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

  constructor(redis: Redis, log: Logger, opts?: { blockMs?: number }) {
    this.redis = redis;
    this.backlogRedis = redis.duplicate({ connectionName: "api-tailer-backlog" });
    this.log = log;
    this.blockMs = opts?.blockMs ?? 1000;
  }

  watch(runId: string, after: number, onOverflow?: () => void): TailSubscription {
    const viewers = this.subs.get(runId) ?? new Set<Sub>();
    const sub: Sub = {
      after,
      buffer: new Set(),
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
      async flush(onEvent, waitForDrain) {
        const events = await backlog();
        if (!viewers.has(sub)) return;
        sub.backlog = undefined;
        for (const event of events) {
          if (!viewers.has(sub)) return;
          onEvent(event);
          const drained = waitForDrain?.();
          if (drained) await drained;
        }
        while (sub.buffer.size > 0) {
          const pending = sub.buffer;
          sub.buffer = new Set();
          for (const entry of pending) {
            if (!viewers.has(sub)) return;
            // Unsent entries in this batch count against the same budget as incoming entries.
            pending.delete(entry);
            sub.bufferedBytes -= entry.bytes;
            onEvent(entry.event);
            const drained = waitForDrain?.();
            if (drained) await drained;
          }
        }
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

  async stop(): Promise<void> {
    this.running = false;
    this.redis.disconnect();
    this.backlogRedis.disconnect();
    await this.loop;
  }

  private async loadBacklog(runId: string, viewers: Set<Sub>, after: number): Promise<RunEvent[]> {
    const entries = await this.backlogRedis.xrange(keys.runEvents(runId), "-", "+");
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
              if (sub.deliver) sub.deliver(ev);
              else if (sub.bufferedBytes + entry.bytes > MAX_BUFFERED_BYTES) sub.overflow();
              else {
                sub.buffer.add(entry);
                sub.bufferedBytes += entry.bytes;
              }
            }
          }
        }
      } catch (err) {
        if (!this.running) return;
        this.log.warn({ err }, "run tailer read failed");
        await delay(500);
      }
    }
  }
}

import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import type { RunEvent } from "@ca/contracts";
import type { Pool } from "@ca/db";
import {
  createMetricsRegistry,
  keys,
  type Logger,
  type MetricsRegistry,
  PERSIST_DLQ,
  PERSIST_GROUP,
  parseEntry,
  parseEntryTraceParent,
  type Redis,
  SpanKind,
  withSpan,
} from "@ca/server-kit";
import { createPersistorMetrics, type PersistorMetrics } from "./metrics.ts";

/** Controls Redis batch sizes, reclaim timing, and the delivery limit. */
export type PersistorOptions = {
  batchSize: number;
  blockMs: number;
  claimIdleMs: number;
  claimEveryMs: number;
  maxDeliveries: number;
};

/** Default settings for a persistor worker. */
export const DEFAULT_OPTIONS: PersistorOptions = {
  batchSize: 500,
  blockMs: 2_000,
  claimIdleMs: 60_000,
  claimEveryMs: 30_000,
  maxDeliveries: 5,
};

/** Connections, logger, and consumer identity for a persistor worker. */
export type PersistorDeps = {
  redis: Redis;
  pool: Pool;
  log: Logger;
  consumer: string;
  options?: Partial<PersistorOptions>;
  metrics?: MetricsRegistry;
};

type StreamEntry = { id: string; fields: string[] };
type StreamBatch = { stream: string; entries: StreamEntry[] };
type ParsedEntry = { entry: StreamEntry; event: RunEvent };
type PoisonEntry = { entry: StreamEntry; reason: "malformed" | "max_deliveries" };

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function parseEntries(reply: unknown): StreamEntry[] {
  if (!isArray(reply)) return [];
  const entries: StreamEntry[] = [];
  for (const row of reply) {
    if (!isArray(row)) continue;
    const [id, fields] = row;
    if (typeof id === "string" && isArray(fields) && fields.every((field) => typeof field === "string")) {
      entries.push({ id, fields });
    }
  }
  return entries;
}

function parseReadReply(reply: unknown): StreamBatch[] {
  if (!isArray(reply)) return [];
  const batches: StreamBatch[] = [];
  for (const row of reply) {
    if (!isArray(row)) continue;
    const [stream, entries] = row;
    if (typeof stream === "string") batches.push({ stream, entries: parseEntries(entries) });
  }
  return batches;
}

/** Drains the Redis persistence streams into the durable run event table. */
export class Persistor {
  private readonly redis: Redis;
  private readonly pool: Pool;
  private readonly log: Logger;
  private readonly consumer: string;
  private readonly options: PersistorOptions;
  private readonly metrics: PersistorMetrics;
  private readonly claimCursors = new Map<string, string>();
  private running = false;

  constructor(deps: PersistorDeps) {
    this.redis = deps.redis;
    this.pool = deps.pool;
    this.log = deps.log;
    this.consumer = deps.consumer;
    this.options = { ...DEFAULT_OPTIONS, ...deps.options };
    this.metrics = createPersistorMetrics(deps.metrics ?? createMetricsRegistry("persistor"));
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Creates the consumer group on every shard, including any existing backlog. */
  async init(): Promise<void> {
    for (const stream of keys.allPersist()) {
      try {
        await this.redis.xgroup("CREATE", stream, PERSIST_GROUP, "0", "MKSTREAM");
      } catch (err) {
        if (!(err instanceof Error && err.message.includes("BUSYGROUP"))) throw err;
      }
    }
  }

  /** Reads and handles one batch of previously undelivered entries. */
  async readOnce(): Promise<number> {
    const streams = keys.allPersist();
    const reply = await this.redis.xreadgroup(
      "GROUP",
      PERSIST_GROUP,
      this.consumer,
      "COUNT",
      this.options.batchSize,
      "BLOCK",
      this.options.blockMs,
      "STREAMS",
      ...streams,
      ...streams.map(() => ">"),
    );

    let count = 0;
    for (const { stream, entries } of parseReadReply(reply)) {
      if (entries.length === 0) continue;
      await this.handle(stream, entries, false);
      count += entries.length;
    }
    return count;
  }

  /** Attempts one reclaim per shard for entries that have been idle long enough. */
  async reclaimOnce(): Promise<number> {
    let count = 0;
    for (const stream of keys.allPersist()) {
      const reply = await this.redis.xautoclaim(
        stream,
        PERSIST_GROUP,
        this.consumer,
        this.options.claimIdleMs,
        this.claimCursors.get(stream) ?? "0-0",
        "COUNT",
        this.options.batchSize,
      );
      const [cursor, claimed] = isArray(reply) ? reply : [];
      this.claimCursors.set(stream, typeof cursor === "string" ? cursor : "0-0");
      const entries = parseEntries(claimed);
      if (entries.length === 0) continue;
      this.metrics.reclaimed.inc(entries.length);
      await this.handle(stream, entries, true);
      count += entries.length;
    }
    await this.refreshPendingMetrics();
    return count;
  }

  /** Reclaims pending work at startup, then consumes new and idle entries until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.running = true;
    const stop = () => {
      this.running = false;
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      try {
        await this.reclaimOnce();
      } catch (err) {
        await this.backoff(err);
      }

      let lastReclaim = Date.now();
      while (!signal.aborted) {
        try {
          await this.readOnce();
          if (!signal.aborted && Date.now() - lastReclaim >= this.options.claimEveryMs) {
            await this.reclaimOnce();
            lastReclaim = Date.now();
          }
        } catch (err) {
          await this.backoff(err);
        }
      }
    } finally {
      signal.removeEventListener("abort", stop);
      this.running = false;
    }
  }

  private async backoff(err: unknown): Promise<void> {
    this.log.warn({ err }, "persistor iteration failed");
    await setTimeout(1_000);
  }

  /**
   * Inserts what parses, dead-letters what never will, and acks both. A row Postgres rejects as bad data
   * stays pending and is retried until it exceeds maxDeliveries. A connectivity error aborts the whole
   * batch instead: counting deliveries during a database outage would dead-letter healthy events.
   */
  private async handle(stream: string, entries: StreamEntry[], checkDeliveries: boolean): Promise<void> {
    this.metrics.batchSize.observe(entries.length);
    const valid: ParsedEntry[] = [];
    const poison: PoisonEntry[] = [];
    for (const entry of entries) {
      const event = parseEntry(entry.fields);
      if (event === null) poison.push({ entry, reason: "malformed" });
      else valid.push({ entry, event });
    }

    const { acked, rejected } =
      valid.length > 0 ? await this.insertEvents(stream, valid) : { acked: [], rejected: [] };
    this.metrics.eventsPersisted.inc(acked.length);
    if (checkDeliveries && rejected.length > 0) {
      const counts = await this.deliveryCounts(stream, rejected);
      for (const entry of rejected) {
        if ((counts.get(entry.id) ?? 0) > this.options.maxDeliveries)
          poison.push({ entry, reason: "max_deliveries" });
      }
    }

    const ids = [...acked];
    for (const { entry, reason } of poison) {
      const dataIndex = entry.fields.findIndex((field, index) => index % 2 === 0 && field === "data");
      const data = dataIndex === -1 ? "" : (entry.fields[dataIndex + 1] ?? "");
      await this.redis.xadd(
        PERSIST_DLQ,
        "*",
        "stream",
        stream,
        "id",
        entry.id,
        "reason",
        reason,
        "data",
        data,
      );
      this.metrics.dlq.inc({ reason });
      this.log.error({ stream, id: entry.id, reason }, "event sent to dead-letter stream");
      ids.push(entry.id);
    }

    if (ids.length === 0) return;
    const results = await this.redis
      .multi()
      .xack(stream, PERSIST_GROUP, ...ids)
      .xdel(stream, ...ids)
      .exec();
    const failed = results?.find(([err]) => err);
    if (!results || failed) throw failed?.[0] ?? new Error("redis transaction aborted");
  }

  private async refreshPendingMetrics(): Promise<void> {
    await Promise.all(
      keys.allPersist().map(async (stream) => {
        try {
          const reply: unknown = await this.redis.xpending(stream, PERSIST_GROUP);
          const pending = isArray(reply) && typeof reply[0] === "number" ? reply[0] : 0;
          this.metrics.pendingEntries.set({ stream }, pending);
        } catch (err) {
          this.log.debug({ err, stream }, "pending metric refresh failed");
        }
      }),
    );
  }

  private async deliveryCounts(stream: string, entries: StreamEntry[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const first = entries[0];
    const last = entries.at(-1);
    if (!first || !last) return counts;

    const reply = await this.redis.xpending(
      stream,
      PERSIST_GROUP,
      first.id,
      last.id,
      entries.length,
      this.consumer,
    );
    if (!isArray(reply)) return counts;
    for (const row of reply) {
      if (!isArray(row)) continue;
      const [id, , , deliveries] = row;
      if (typeof id === "string" && typeof deliveries === "number") counts.set(id, deliveries);
    }
    return counts;
  }

  /** Returns the ids that are safely stored, and the entries Postgres rejected as bad data. */
  private async insertEvents(
    stream: string,
    entries: ParsedEntry[],
  ): Promise<{ acked: string[]; rejected: StreamEntry[] }> {
    const started = performance.now();
    const linkTraceParents = entries.map(({ entry }) => parseEntryTraceParent(entry.fields));
    try {
      return await withSpan(
        "persistor",
        "persistor.insert_batch",
        {
          kind: SpanKind.CONSUMER,
          linkTraceParents,
          attributes: { "ca.stream": stream, "ca.batch_size": entries.length },
        },
        () => this.insertEventsTimed(stream, entries),
      );
    } finally {
      this.metrics.insertDuration.observe((performance.now() - started) / 1000);
    }
  }

  private async insertEventsTimed(
    stream: string,
    entries: ParsedEntry[],
  ): Promise<{ acked: string[]; rejected: StreamEntry[] }> {
    const unique = new Map<string, RunEvent>();
    for (const { event } of entries) {
      const key = `${event.runId}:${event.seq}`;
      if (!unique.has(key)) unique.set(key, event);
    }
    const events = Array.from(unique.values());

    try {
      await this.pool.query(
        `INSERT INTO run_events (run_id, seq, type, payload, created_at)
         SELECT * FROM unnest($1::uuid[], $2::bigint[], $3::text[], $4::jsonb[], $5::timestamptz[])
         ON CONFLICT (run_id, seq) DO NOTHING`,
        [
          events.map((event) => event.runId),
          events.map((event) => event.seq),
          events.map((event) => event.type),
          events.map((event) => JSON.stringify(event.payload)),
          events.map((event) => event.ts),
        ],
      );
      return { acked: entries.map(({ entry }) => entry.id), rejected: [] };
    } catch (err) {
      if (!isDataError(err)) throw err;
      // One bad row aborts the bulk insert. Retrying individually lets the rest of the batch advance.
    }

    const acked: string[] = [];
    const rejected: StreamEntry[] = [];
    for (const { entry, event } of entries) {
      try {
        await this.pool.query(
          `INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (run_id, seq) DO NOTHING`,
          [event.runId, event.seq, event.type, JSON.stringify(event.payload), event.ts],
        );
        this.metrics.fallbackInserts.inc({ outcome: "acked" });
        acked.push(entry.id);
      } catch (err) {
        if (!isDataError(err)) throw err;
        this.metrics.fallbackInserts.inc({ outcome: "rejected" });
        this.log.warn(
          { err, stream, id: entry.id },
          "event rejected by Postgres; leaving it pending for redelivery",
        );
        rejected.push(entry);
      }
    }
    return { acked, rejected };
  }
}

/** SQLSTATE classes 22 (data exception) and 23 (integrity violation): the row itself is bad, retrying will not help. */
function isDataError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const { code } = err;
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("23"));
}

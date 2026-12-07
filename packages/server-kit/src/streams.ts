import { type RunEvent, RunEvent as RunEventSchema } from "@ca/contracts";
import { Redis } from "ioredis";

export { Redis };

/**
 * Two streams (see docs/adr/0005):
 *
 * - `run:{id}:live`    a capped log of run events that live viewers tail with XREAD. Entry IDs are seqs.
 *                      No deployment used the v1 key, so there is no migration. Local Redis can be reset
 *                      with `bun run infra:down -- -v`.
 * - `persist:{shard}`  persistable events of every run, sharded by run id. A work queue drained by the
 *                      persistor consumer group. Never trimmed by length (that would drop unprocessed
 *                      work); the persistor deletes entries after acking them.
 *
 * A persistable event reaches the live stream only after the persist stream accepts it. This keeps
 * lastStreamSeq from acknowledging a persistable event that could be lost. If the live write fails,
 * the adapter resends the unacked event and Postgres ignores the duplicate. Ordered writes take two
 * round trips for persistable events and avoid the cross-slot MULTI Redis Cluster would reject.
 */
export const PERSIST_SHARDS = 8;
export const PERSIST_GROUP = "persistors";
export const PERSIST_DLQ = "persist:dlq";
export const RUN_STREAM_MAXLEN = 5000;

export const keys = {
  runEvents: (runId: string) => `run:${runId}:live`,
  persist: (shard: number) => `persist:${shard}`,
  allPersist: () => Array.from({ length: PERSIST_SHARDS }, (_, i) => `persist:${i}`),
} as const;

/** FNV-1a over the run id: stable across processes and languages, unlike a JS object hash. */
export function shardOf(runId: string, shards = PERSIST_SHARDS): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < runId.length; i++) {
    h ^= runId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % shards;
}

export function createRedis(url: string, name: string): Redis {
  return new Redis(url, {
    connectionName: name,
    // Commands wait for a reconnect instead of failing instantly; the caller's own timeouts still apply.
    maxRetriesPerRequest: 3,
    enableAutoPipelining: false,
  });
}

/**
 * Writes persistable events to the persist stream before the live stream, so lastStreamSeq only
 * covers persistable events accepted for persistence. If the second write fails, the adapter
 * resends the unacked event and Postgres ignores the duplicate. The two writes take two round trips
 * and avoid a cross-slot MULTI in Redis Cluster. Ephemeral events only go to the live stream.
 *
 * The gateway processes each socket in order, acks after storage, and stops on write failure. The adapter
 * resends unacked persistable events in order before sending new ones, so an ID at or below the stream
 * top is already stored for those events.
 * Ephemeral `message.delta` events are best-effort. The adapter never resends them, and a delta whose
 * first write arrives after a higher seq on a new socket is rejected as a duplicate. The persisted
 * `message` carries the authoritative text if a fragment of the typing animation is lost.
 */
export async function appendEvent(redis: Redis, ev: RunEvent, traceParent?: string | null): Promise<void> {
  const data = JSON.stringify(ev);
  if (!ev.ephemeral) {
    const fields = traceParent ? ["data", data, "traceparent", traceParent] : ["data", data];
    await redis.xadd(keys.persist(shardOf(ev.runId)), "*", ...fields);
  }
  try {
    await redis.xadd(
      keys.runEvents(ev.runId),
      "MAXLEN",
      "~",
      RUN_STREAM_MAXLEN,
      `${ev.seq}-0`,
      "seq",
      String(ev.seq),
      "data",
      data,
    );
  } catch (err) {
    if (!(err instanceof Error && err.message.includes("equal or smaller than the target stream top item"))) {
      throw err;
    }
  }
}

/** The newest live entry ID holds the highest stored seq. An empty stream has seq 0. */
export async function lastStreamSeq(redis: Redis, runId: string): Promise<number> {
  const entries = await redis.xrevrange(keys.runEvents(runId), "+", "-", "COUNT", 1);
  const id = entries[0]?.[0];
  return id && /^\d+-0$/.test(id) ? Number(id.slice(0, -2)) : 0;
}

/** Parses the `data` field of a stream entry. Returns null for a malformed entry. */
export function parseEntry(fields: string[]): RunEvent | null {
  const i = fields.indexOf("data");
  if (i < 0) return null;
  try {
    const r = RunEventSchema.safeParse(JSON.parse(fields[i + 1] ?? ""));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Extracts the optional W3C traceparent stored alongside a persist stream entry. */
export function parseEntryTraceParent(fields: string[]): string | null {
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === "traceparent") return fields[i + 1] || null;
  }
  return null;
}

/** After a run ends, keep its live stream for a day for late viewers, then let Redis drop it. */
export async function expireRunStream(redis: Redis, runId: string, seconds = 24 * 3600): Promise<void> {
  await redis.expire(keys.runEvents(runId), seconds);
}

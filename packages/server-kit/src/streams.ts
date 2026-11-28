import { type RunEvent, RunEvent as RunEventSchema } from "@ca/contracts";
import { Redis } from "ioredis";

export { Redis };

/**
 * Two streams (see docs/adr/0005):
 *
 * - `run:{id}:events`  every event of one run, ephemeral deltas included. A capped log that live viewers
 *                      tail with XREAD. Trimmed to ~5000 entries and expired a day after the run ends.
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
  runEvents: (runId: string) => `run:${runId}:events`,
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
 */
export async function appendEvent(redis: Redis, ev: RunEvent): Promise<void> {
  const data = JSON.stringify(ev);
  if (!ev.ephemeral) await redis.xadd(keys.persist(shardOf(ev.runId)), "*", "data", data);
  await redis.xadd(
    keys.runEvents(ev.runId),
    "MAXLEN",
    "~",
    RUN_STREAM_MAXLEN,
    "*",
    "seq",
    String(ev.seq),
    "data",
    data,
  );
}

/**
 * The highest seq among a run's most recent live-stream entries, or 0. Not simply the last entry: a resent
 * or late event can be appended after a higher one, so the newest entry is not always the highest seq.
 */
export async function lastStreamSeq(redis: Redis, runId: string, window = 200): Promise<number> {
  const entries = await redis.xrevrange(keys.runEvents(runId), "+", "-", "COUNT", window);
  let max = 0;
  for (const [, fields] of entries) {
    const i = fields.indexOf("seq");
    if (i >= 0) max = Math.max(max, Number(fields[i + 1]));
  }
  return max;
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

/** After a run ends, keep its live stream for a day for late viewers, then let Redis drop it. */
export async function expireRunStream(redis: Redis, runId: string, seconds = 24 * 3600): Promise<void> {
  await redis.expire(keys.runEvents(runId), seconds);
}

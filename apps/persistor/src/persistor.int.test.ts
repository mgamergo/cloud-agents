import { randomUUID } from "node:crypto";
import type { RunEvent } from "@ca/contracts";
import { createPool } from "@ca/db";
import { seedRun, startTestDb, type TestDb } from "@ca/db/testing";
import { appendEvent, createLogger, keys, PERSIST_DLQ, PERSIST_GROUP, shardOf } from "@ca/server-kit";
import { startTestRedis, type TestRedis } from "@ca/server-kit/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Persistor } from "./persistor.ts";

let db: TestDb;
let testRedis: TestRedis;

beforeAll(async () => {
  const setups = [
    startTestDb().then((started) => {
      db = started;
    }),
    startTestRedis().then((started) => {
      testRedis = started;
    }),
  ];
  await Promise.all(setups).catch(async (err: unknown) => {
    await Promise.allSettled(setups);
    throw err;
  });
});

afterAll(async () => {
  await Promise.all([db?.stop(), testRedis?.stop()]);
});

async function createPersistor(): Promise<Persistor> {
  const log = createLogger("test");
  log.level = "silent";
  const persistor = new Persistor({
    redis: testRedis.redis,
    pool: db.pool,
    log,
    consumer: `c-${randomUUID()}`,
    options: { blockMs: 100, claimIdleMs: 0, maxDeliveries: 2, batchSize: 500 },
  });
  await persistor.init();
  return persistor;
}

function logEvent(runId: string, seq: number): RunEvent {
  return {
    runId,
    seq,
    ts: new Date().toISOString(),
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: "hello" },
  };
}

async function drain(persistor: Persistor): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if ((await persistor.readOnce()) === 0) return;
  }
  throw new Error("persist streams did not drain after 10 reads");
}

async function rowCount(runId: string): Promise<number | undefined> {
  const result = await db.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM run_events WHERE run_id = $1",
    [runId],
  );
  return result.rows[0]?.n;
}

async function pendingCount(stream: string): Promise<unknown> {
  const [count] = await testRedis.redis.xpending(stream, PERSIST_GROUP);
  return count;
}

async function lastDeadLetterReason(): Promise<string | undefined> {
  const [entry] = await testRedis.redis.xrevrange(PERSIST_DLQ, "+", "-", "COUNT", 1);
  const fields = entry?.[1];
  if (!fields) return undefined;
  const index = fields.findIndex((field, i) => i % 2 === 0 && field === "reason");
  return index === -1 ? undefined : fields[index + 1];
}

describe("Persistor", () => {
  it("persists events from every shard exactly once and empties the streams", async () => {
    const { redis } = testRedis;
    const runs = await Promise.all([seedRun(db.pool), seedRun(db.pool), seedRun(db.pool)]);
    for (const { runId } of runs) {
      for (let seq = 1; seq <= 5; seq++) {
        await appendEvent(redis, logEvent(runId, seq));
      }
      await appendEvent(redis, {
        runId,
        seq: 6,
        ts: new Date().toISOString(),
        type: "message.delta",
        ephemeral: true,
        payload: { messageId: "t1", delta: "x" },
      });
    }

    const persistor = await createPersistor();
    await drain(persistor);

    for (const { runId } of runs) {
      expect(await rowCount(runId)).toBe(5);
    }
    for (const stream of keys.allPersist()) {
      expect(await redis.xlen(stream)).toBe(0);
      expect(await pendingCount(stream)).toBe(0);
    }
  });

  it("is idempotent when the same event is delivered twice", async () => {
    const persistor = await createPersistor();
    const { runId } = await seedRun(db.pool);
    const event = logEvent(runId, 1);
    await appendEvent(testRedis.redis, event);
    await appendEvent(testRedis.redis, event);

    await drain(persistor);

    expect(await rowCount(runId)).toBe(1);
  });

  it("recovers entries a crashed consumer took but never acked", async () => {
    const { redis } = testRedis;
    const persistor = await createPersistor();
    const { runId } = await seedRun(db.pool);
    const first = logEvent(runId, 1);
    await appendEvent(redis, first);
    await appendEvent(redis, logEvent(runId, 2));
    await appendEvent(redis, logEvent(runId, 3));

    const stream = keys.persist(shardOf(runId));
    await redis.xreadgroup("GROUP", PERSIST_GROUP, "dead-consumer", "COUNT", 100, "STREAMS", stream, ">");
    expect(await pendingCount(stream)).toBe(3);
    await db.pool.query(
      "INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES ($1, $2, $3, $4, $5)",
      [first.runId, first.seq, first.type, JSON.stringify(first.payload), first.ts],
    );

    await persistor.reclaimOnce();

    expect(await rowCount(runId)).toBe(3);
    expect(await pendingCount(stream)).toBe(0);
  });

  it("dead-letters malformed entries", async () => {
    const { redis } = testRedis;
    const persistor = await createPersistor();
    const stream = keys.persist(0);
    const before = await redis.xlen(PERSIST_DLQ);
    await redis.xadd(stream, "*", "data", "{not json");

    await drain(persistor);

    expect(await redis.xlen(PERSIST_DLQ)).toBe(before + 1);
    expect(await lastDeadLetterReason()).toBe("malformed");
    expect(await pendingCount(stream)).toBe(0);
  });

  it("inserts good rows even when one row in the batch is rejected, then dead-letters the bad one", async () => {
    const { redis } = testRedis;
    const persistor = await createPersistor();
    const { runId } = await seedRun(db.pool);
    const shard = shardOf(runId);
    const stream = keys.persist(shard);
    let badId: string | undefined;
    for (let attempt = 0; attempt < 1_000; attempt++) {
      const candidate = randomUUID();
      if (shardOf(candidate) === shard) {
        badId = candidate;
        break;
      }
    }
    if (!badId) throw new Error(`could not generate a run ID on shard ${shard}`);

    const before = await redis.xlen(PERSIST_DLQ);
    await appendEvent(redis, logEvent(runId, 1));
    await appendEvent(redis, logEvent(badId, 1));
    await appendEvent(redis, logEvent(runId, 2));
    await persistor.readOnce();

    expect(await rowCount(runId)).toBe(2);
    expect(await pendingCount(stream)).toBe(1);
    expect(await redis.xlen(PERSIST_DLQ)).toBe(before);

    for (let attempt = 0; attempt < 5; attempt++) {
      await persistor.reclaimOnce();
      if ((await redis.xlen(PERSIST_DLQ)) > before) break;
    }

    expect(await redis.xlen(PERSIST_DLQ)).toBe(before + 1);
    expect(await lastDeadLetterReason()).toBe("max_deliveries");
    expect(await pendingCount(stream)).toBe(0);
  });

  it("does not dead-letter a healthy event just because it was redelivered many times", async () => {
    const redis = testRedis.redis;
    const persistor = await createPersistor();
    const { runId } = await seedRun(db.pool);
    const stream = keys.persist(shardOf(runId));
    await appendEvent(redis, logEvent(runId, 1));
    const taken = (await redis.xreadgroup(
      "GROUP",
      PERSIST_GROUP,
      "dead-consumer",
      "COUNT",
      100,
      "STREAMS",
      stream,
      ">",
    )) as [string, [string, string[]][]][] | null;
    const id = taken?.[0]?.[1].find(([, fields]) => fields.join(" ").includes(runId))?.[0];
    expect(id).toBeDefined();
    for (let i = 0; i < 5; i++) await redis.xclaim(stream, PERSIST_GROUP, "dead-consumer", 0, String(id));
    const before = await redis.xlen(PERSIST_DLQ);

    await persistor.reclaimOnce();

    expect(await rowCount(runId)).toBe(1);
    expect(await redis.xlen(PERSIST_DLQ)).toBe(before);
  });

  it("leaves entries pending, without dead-lettering, while Postgres is unreachable", async () => {
    const redis = testRedis.redis;
    const { runId } = await seedRun(db.pool);
    await appendEvent(redis, logEvent(runId, 1));
    const before = await redis.xlen(PERSIST_DLQ);
    const log = createLogger("test");
    log.level = "silent";
    const deadPool = createPool("postgres://nobody:nothing@127.0.0.1:1/none", { onError: () => {} });
    const broken = new Persistor({
      redis,
      pool: deadPool,
      log,
      consumer: `c-${randomUUID()}`,
      options: { blockMs: 100, claimIdleMs: 0, maxDeliveries: 0 },
    });
    await broken.init();
    for (let i = 0; i < 3; i++)
      await expect(broken.reclaimOnce().then(() => broken.readOnce())).rejects.toThrow();
    await deadPool.end();

    expect(await redis.xlen(PERSIST_DLQ)).toBe(before);
    await drain(await createPersistor());
    await (await createPersistor()).reclaimOnce();
    expect(await rowCount(runId)).toBe(1);
  });
});

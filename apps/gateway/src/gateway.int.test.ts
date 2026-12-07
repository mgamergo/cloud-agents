import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CloseCode, GatewayToSandbox, objectKeys, type RunEvent, type SandboxToGateway } from "@ca/contracts";
import { createPool, getRun, transition } from "@ca/db";
import { seedRun, startTestDb, type TestDb } from "@ca/db/testing";
import {
  appendEvent,
  createLogger,
  keys,
  lastStreamSeq,
  MemoryBlobStore,
  parseEntry,
  shardOf,
  signRunToken,
} from "@ca/server-kit";
import { startTestRedis, type TestRedis } from "@ca/server-kit/testing";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { cancelledAmong, createGateway, type Gateway } from "./gateway.ts";
import { ProgressTracker } from "./progress.ts";

const SECRET = "s".repeat(32);
const clients = new Set<WebSocket>();
let db: TestDb;
let cache: TestRedis;
let blobs: MemoryBlobStore;
let gateway: Gateway;
let port: number;

beforeAll(async () => {
  await Promise.all([
    startTestDb().then((started) => {
      db = started;
    }),
    startTestRedis().then((started) => {
      cache = started;
    }),
  ]);
  blobs = new MemoryBlobStore();
  const log = createLogger("test");
  log.level = "silent";
  gateway = await createGateway({
    pool: db.pool,
    databaseUrl: db.url,
    redis: cache.redis,
    blobs,
    log,
    tokenSecret: SECRET,
    progressEveryMs: 100,
  });
  port = await gateway.listen(0);
});

afterEach(() => {
  for (const ws of clients) ws.terminate();
});

afterAll(async () => {
  try {
    await gateway?.close();
  } finally {
    await Promise.all([db?.stop(), cache?.stop()]);
  }
});

async function provisioningRun() {
  const { runId, taskId } = await seedRun(db.pool);
  await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w1" } });
  return { runId, taskId, token: await signRunToken(SECRET, runId, new Date(Date.now() + 600_000)) };
}

async function connect(token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/sandbox`, {
    headers: { authorization: `Bearer ${token}` },
  });
  clients.add(ws);
  const messages: GatewayToSandbox[] = [];
  const consumed = new Set<GatewayToSandbox>();
  ws.on("message", (data) => messages.push(GatewayToSandbox.parse(JSON.parse(data.toString()))));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => {
      clients.delete(ws);
      resolve({ code, reason: reason.toString() });
    });
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    void closed.then(() => resolve());
  });
  return {
    ws,
    messages,
    closed,
    send(msg: SandboxToGateway) {
      ws.send(JSON.stringify(msg));
    },
    async next<T extends GatewayToSandbox["type"]>(type: T, timeoutMs = 5000) {
      const end = Date.now() + timeoutMs;
      do {
        const message = messages.find(
          (msg): msg is Extract<GatewayToSandbox, { type: T }> => msg.type === type && !consumed.has(msg),
        );
        if (message) {
          consumed.add(message);
          return message;
        }
        await delay(10);
      } while (Date.now() < end);
      throw new Error(`timed out waiting for ${type}`);
    },
  };
}

async function hello(token: string, runId: string) {
  const client = await connect(token);
  client.send({ type: "hello", runId, adapterVersion: "test" });
  return { client, welcome: await client.next("welcome") };
}

function ev(runId: string, seq: number, ephemeral = false): RunEvent {
  const ts = new Date().toISOString();
  if (ephemeral) {
    return {
      runId,
      seq,
      ts,
      type: "message.delta",
      ephemeral: true,
      payload: { messageId: "t1", delta: "x" },
    };
  }
  return { runId, seq, ts, type: "log", ephemeral: false, payload: { level: "info", message: `m${seq}` } };
}

async function persistedFor(runId: string) {
  const entries = await cache.redis.xrange(keys.persist(shardOf(runId)), "-", "+");
  return entries.map(([, fields]) => parseEntry(fields)).filter((event) => event?.runId === runId);
}

it("hello moves PROVISIONING to RUNNING and welcomes with the spec", async () => {
  const { runId, token } = await provisioningRun();
  const { welcome } = await hello(token, runId);
  expect((await getRun(db.pool, runId))?.status).toBe("RUNNING");
  expect(welcome.spec).toMatchObject({ repo: "acme/widgets", prompt: "fix the bug", runId });
  expect(welcome.ackedUpTo).toBe(0);
});

it("stores events in both streams and acks cumulatively", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  client.send({ type: "event", event: ev(runId, 1) });
  client.send({ type: "event", event: ev(runId, 2, true) });
  client.send({ type: "event", event: ev(runId, 3) });
  for (const seq of [1, 2, 3]) expect((await client.next("ack")).upTo).toBe(seq);
  expect(await cache.redis.xlen(keys.runEvents(runId))).toBe(3);
  expect(await persistedFor(runId)).toHaveLength(2);
});

it("a failed persist write never shows up as acked", async () => {
  const runId = randomUUID();
  const isolated = cache.redis.duplicate();
  try {
    await isolated.select(1);
    try {
      await isolated.set(keys.persist(shardOf(runId)), "not-a-stream");
      await expect(appendEvent(isolated, ev(runId, 1))).rejects.toThrow();
      expect(await isolated.exists(keys.runEvents(runId))).toBe(0);
      expect(await lastStreamSeq(isolated, runId)).toBe(0);
    } finally {
      await isolated.flushdb();
    }
  } finally {
    isolated.disconnect();
  }
});

it("resumes after a reconnect with ackedUpTo", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  for (const seq of [1, 2]) client.send({ type: "event", event: ev(runId, seq) });
  for (const seq of [1, 2]) expect((await client.next("ack")).upTo).toBe(seq);
  client.ws.close();
  await client.closed;
  const { welcome } = await hello(token, runId);
  expect(welcome.ackedUpTo).toBe(2);
  expect((await getRun(db.pool, runId))?.status).toBe("RUNNING");
});

it("acks a resent event without adding a duplicate to the live stream", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  for (const seq of [1, 2, 3]) client.send({ type: "event", event: ev(runId, seq) });
  for (const seq of [1, 2, 3]) expect((await client.next("ack")).upTo).toBe(seq);
  client.ws.close();
  await client.closed;

  const again = await hello(token, runId);
  expect(again.welcome.ackedUpTo).toBe(3);
  again.client.send({ type: "event", event: ev(runId, 2) });
  expect((await again.client.next("ack")).upTo).toBe(3);
  expect(await cache.redis.xlen(keys.runEvents(runId))).toBe(3);
});

it("serves metrics and readiness", async () => {
  const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
  expect(ready.status).toBe(200);
  expect(await ready.json()).toMatchObject({
    ok: true,
    checks: { postgres: true, redis: true, cancelListener: true },
  });

  const response = await fetch(`http://127.0.0.1:${port}/metrics`);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("ca_gateway_connections_active");
  expect(text).toContain("ca_gateway_progress_dirty_runs");
  expect(text).toContain("ca_gateway_events_ingested_total");
});

it("rejects a bad token and a finished run", async () => {
  const { runId } = await provisioningRun();
  const expires = new Date(Date.now() + 600_000);
  const bad = await connect(await signRunToken("x".repeat(32), runId, expires));
  expect((await bad.next("reject")).reason).toBe("invalid run token");
  expect((await bad.closed).code).toBe(CloseCode.Rejected);

  const finished = await seedRun(db.pool);
  await transition(db.pool, { runId: finished.runId, to: "FAILED" });
  const terminal = await connect(await signRunToken(SECRET, finished.runId, expires));
  expect(await terminal.next("reject")).toMatchObject({ reason: "run is FAILED", status: "FAILED" });
  expect((await terminal.closed).code).toBe(CloseCode.Rejected);
});

it("rejects events for another run", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  client.send({ type: "event", event: ev(randomUUID(), 1) });
  expect((await client.closed).code).toBe(CloseCode.BadMessage);
});

it("accepts artifact uploads only with the run's own token", async () => {
  const { runId, token } = await provisioningRun();
  await hello(token, runId);
  const url = `http://127.0.0.1:${port}/v1/runs/${runId}/artifacts/diff`;
  const put = { method: "PUT", body: "diff --git a b" };
  const response = await fetch(url, { ...put, headers: { authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ key: objectKeys.diff(runId) });
  expect(blobs.objects.get(objectKeys.diff(runId))).toBe("diff --git a b");

  const repeat = await fetch(url, { ...put, headers: { authorization: `Bearer ${token}` } });
  expect(repeat.status).toBe(200);
  const overwrite = await fetch(url, {
    ...put,
    body: "different patch",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(overwrite.status).toBe(409);
  expect(blobs.objects.get(objectKeys.diff(runId))).toBe("diff --git a b");

  const other = await provisioningRun();
  const forbidden = await fetch(url, { ...put, headers: { authorization: `Bearer ${other.token}` } });
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({ error: "forbidden" });
  const unauthorized = await fetch(url, put);
  expect(unauthorized.status).toBe(401);
  expect(await unauthorized.json()).toMatchObject({ error: "unauthorized" });
});

it("done moves the run to FINALIZING once", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  const done = {
    type: "done",
    summary: "s",
    changedFiles: ["a.ts"],
    baseSha: "abc",
    diffKey: objectKeys.diff(runId),
    transcriptKey: objectKeys.transcript(runId),
    lastSeq: 0,
  } satisfies SandboxToGateway;
  await blobs.put(done.diffKey, "patch");
  await blobs.put(done.transcriptKey, "");
  client.send(done);
  await client.next("done.ack");
  expect((await client.closed).code).toBe(1000);
  expect(await getRun(db.pool, runId)).toMatchObject({
    status: "FINALIZING",
    summary: "s",
    baseSha: "abc",
    diffObjectKey: done.diffKey,
  });

  const retry = await hello(token, runId);
  retry.client.send(done);
  await retry.client.next("done.ack");
  expect((await retry.client.closed).code).toBe(1000);
  expect((await getRun(db.pool, runId))?.status).toBe("FINALIZING");
});

it("rejects done with another run's artifact key", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  client.send({
    type: "done",
    summary: "s",
    changedFiles: ["a.ts"],
    baseSha: "abc",
    diffKey: objectKeys.diff(randomUUID()),
    transcriptKey: objectKeys.transcript(runId),
    lastSeq: 0,
  });
  expect(await client.closed).toEqual({
    code: CloseCode.BadMessage,
    reason: "artifact keys do not belong to this run",
  });
  expect((await getRun(db.pool, runId))?.status).toBe("RUNNING");
});

it("fail with a retryable code queues the next attempt", async () => {
  const cases = [
    { code: "model_unavailable", runs: 2 },
    { code: "refused", runs: 1 },
  ] as const;
  for (const { code, runs } of cases) {
    const { runId, taskId, token } = await provisioningRun();
    const { client } = await hello(token, runId);
    client.send({ type: "fail", code, message: "down", lastSeq: 0 });
    await client.next("done.ack");
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FAILED", errorCode: code });
    const { rows } = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM runs WHERE task_id = $1",
      [taskId],
    );
    expect(rows[0]?.n).toBe(runs);
  }
});

it("pushes cancel to the sandbox", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  await transition(db.pool, { runId, to: "CANCELLING" });
  expect((await client.next("control")).action).toBe("cancel");
});

it("finds only cancelling runs when reconciling missed notifications", async () => {
  const running = await provisioningRun();
  await transition(db.pool, { runId: running.runId, to: "RUNNING" });
  const cancelling = await provisioningRun();
  await transition(db.pool, { runId: cancelling.runId, to: "CANCELLING" });
  const queued = await seedRun(db.pool);

  expect(await cancelledAmong(db.pool, [running.runId, cancelling.runId, queued.runId])).toEqual([
    cancelling.runId,
  ]);
});

it("records progress in batches", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  for (const seq of [1, 2, 3, 4, 5]) client.send({ type: "event", event: ev(runId, seq) });
  for (const seq of [1, 2, 3, 4, 5]) expect((await client.next("ack")).upTo).toBe(seq);
  await delay(300);
  const run = await getRun(db.pool, runId);
  expect(run?.lastEventSeq).toBe(5);
  expect(run?.lastEventAt).toBeInstanceOf(Date);
});

it("rejects a single-run progress flush when the write fails", async () => {
  const brokenPool = createPool("postgres://nobody:nothing@127.0.0.1:1/none", { onError: () => {} });
  const log = createLogger("test");
  log.level = "silent";
  const tracker = new ProgressTracker(brokenPool, log, 60_000);
  const runId = randomUUID();
  try {
    tracker.mark(runId, 5);
    await expect(tracker.flush(runId)).rejects.toThrow();
  } finally {
    await brokenPool.end();
  }
});

it("stops acking after a failed write", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  const stream = keys.runEvents(runId);
  await cache.redis.set(stream, "not-a-stream");
  try {
    client.send({ type: "event", event: ev(runId, 1) });
    client.send({ type: "event", event: ev(runId, 2) });
    expect((await client.closed).code).toBe(1011);
    expect(client.messages.some((msg) => msg.type === "ack")).toBe(false);
    expect((await persistedFor(runId)).some((event) => event?.seq === 2)).toBe(false);
  } finally {
    await cache.redis.del(stream);
  }
});

it("never advertises the adapter's claimed lastSeq as stored", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  client.send({ type: "event", event: ev(runId, 1) });
  await client.next("ack");
  await blobs.put(objectKeys.transcript(runId), "");
  // The adapter claims 50 events, but only seq 1 ever reached Redis.
  client.send({
    type: "done",
    summary: "s",
    changedFiles: [],
    baseSha: "abc",
    diffKey: null,
    transcriptKey: objectKeys.transcript(runId),
    lastSeq: 50,
  });
  await client.next("done.ack");
  await client.closed;

  const again = await hello(token, runId);
  expect(again.welcome.ackedUpTo).toBe(1);
  expect((await getRun(db.pool, runId))?.lastEventSeq).toBe(1);
});

it("ignores events queued behind a terminal message", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  client.send({ type: "fail", code: "refused", message: "no", lastSeq: 0 });
  client.send({ type: "event", event: ev(runId, 1) });
  await client.next("done.ack");
  await client.closed;
  expect(await cache.redis.xlen(keys.runEvents(runId))).toBe(0);
});

it("replays done only after both immutable artifact writes have completed", async () => {
  const { runId, token } = await provisioningRun();
  const { client } = await hello(token, runId);
  const done = {
    type: "done",
    summary: "ready",
    changedFiles: ["a.ts"],
    baseSha: "abc",
    diffKey: objectKeys.diff(runId),
    transcriptKey: objectKeys.transcript(runId),
    lastSeq: 0,
  } satisfies SandboxToGateway;
  let storeDiff: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    storeDiff = resolve;
  });
  const write = blobs.putIfAbsent.bind(blobs);
  const spy = vi.spyOn(blobs, "putIfAbsent").mockImplementation(async (...args) => {
    await pending;
    return write(...args);
  });
  const uploading = fetch(`http://127.0.0.1:${port}/v1/runs/${runId}/artifacts/diff`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: "patch bytes",
  });
  try {
    await blobs.put(done.transcriptKey, "");
    await expect.poll(() => spy.mock.calls.length).toBe(1);
    client.send(done);
    expect((await client.closed).code).toBe(1011);
    expect(client.messages.some(({ type }) => type === "done.ack")).toBe(false);
    expect((await getRun(db.pool, runId))?.status).toBe("RUNNING");

    storeDiff();
    expect((await uploading).status).toBe(200);
    const reconnected = await hello(token, runId);
    reconnected.client.send(done);
    await reconnected.client.next("done.ack");
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FINALIZING", diffObjectKey: done.diffKey });
  } finally {
    storeDiff();
    await uploading.catch(() => {});
    spy.mockRestore();
  }
});

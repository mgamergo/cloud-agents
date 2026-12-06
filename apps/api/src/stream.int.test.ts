import { setTimeout as delay } from "node:timers/promises";
import {
  ApiError,
  CreateTaskResult,
  MODEL_CATALOG,
  type RunEvent,
  SSE_EVENTS,
  StatusChange,
  TaskList,
} from "@ca/contracts";
import { PostgresListener, transition } from "@ca/db";
import { startTestDb, type TestDb } from "@ca/db/testing";
import {
  appendEvent,
  createLogger,
  createRedis,
  keys,
  MemoryBlobStore,
  type Redis,
  RUN_STREAM_MAXLEN,
} from "@ca/server-kit";
import { startTestRedis, type TestRedis } from "@ca/server-kit/testing";
import type { FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "./app.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { RunTailer } from "./live/tailer.ts";

type SseEvent = { id?: number; event: string; data: unknown };

const sessionSecret = "s".repeat(40);
const repo = { fullName: "acme/sample-repo", installationId: 42, defaultBranch: "main" };
const controllers = new Set<AbortController>();
let db: TestDb;
let cache: TestRedis;
let tailerRedis: Redis;
let app: FastifyInstance;
let baseUrl: string;

beforeAll(async () => {
  await Promise.all([
    startTestDb().then((started) => {
      db = started;
    }),
    startTestRedis().then((started) => {
      cache = started;
    }),
  ]);
  const log = createLogger("test");
  log.level = "silent";
  tailerRedis = createRedis(cache.url, "api-tailer");
  app = await buildApp({
    pool: db.pool,
    databaseUrl: db.url,
    redis: cache.redis,
    tailerRedis,
    blobs: new MemoryBlobStore(),
    log,
    // The fan-out test opens 12 streams for one owner; the per-owner cap is covered in oidc.int.test.ts.
    config: {
      sessionSecret,
      cookieSecure: false,
      enableDevLogin: true,
      agentModel: "claude-opus-5-5",
      agentModels: MODEL_CATALOG.filter(({ id }) => id === "claude-opus-5-5" || id === "qwen/qwen4-35b-a3b"),
      devRepos: [repo],
      ssePerOwner: 16,
    },
  });
  baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const controller of controllers) controller.abort();
  controllers.clear();
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await Promise.all([db?.stop(), cache?.stop()]);
  }
});

function parseEvent(frame: string): SseEvent | null {
  let id: number | undefined;
  let event = "message";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("id: ")) id = Number(line.slice(4));
    if (line.startsWith("event: ")) event = line.slice(7);
    if (line.startsWith("data: ")) data.push(line.slice(6));
  }
  if (data.length === 0) return null;
  return { id, event, data: JSON.parse(data.join("\n")) };
}

async function openStream(path: string, { cookie, lastEventId }: { cookie: string; lastEventId?: number }) {
  const controller = new AbortController();
  controllers.add(controller);
  const headers = new Headers({ cookie });
  if (lastEventId !== undefined) headers.set("Last-Event-ID", String(lastEventId));
  const response = await fetch(baseUrl + path, { headers, signal: controller.signal });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("stream response has no body");
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  const consumed = new Set<SseEvent>();
  let finished = false;
  let failure: unknown;

  const read = async (): Promise<void> => {
    let pending = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split("\n\n");
      pending = frames.pop() ?? "";
      for (const frame of frames) {
        const parsed = parseEvent(frame);
        if (parsed) events.push(parsed);
      }
    }
  };

  void read().catch((err: unknown) => {
    if (!controller.signal.aborted) failure = err;
  });
  return {
    events,
    get finished() {
      return finished;
    },
    close() {
      controller.abort();
      controllers.delete(controller);
    },
    async next(predicate: (event: SseEvent) => boolean, timeoutMs = 5000): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      do {
        if (failure) throw failure;
        const event = events.find((item) => !consumed.has(item) && predicate(item));
        if (event) {
          consumed.add(event);
          return event;
        }
        if (finished) throw new Error("stream ended before the expected event");
        await delay(10);
      } while (Date.now() < deadline);
      throw new Error(`timed out waiting for event on ${path}`);
    },
  };
}

async function login(name: string): Promise<string> {
  const response = await app.inject({ method: "POST", url: "/v1/auth/dev-login", payload: { name } });
  expect(response.statusCode).toBe(200);
  const header = response.headers["set-cookie"];
  const cookie = typeof header === "string" ? header.split(";")[0] : undefined;
  if (!cookie) throw new Error("login did not set a session cookie");
  return cookie;
}

async function createRun(cookie: string): Promise<CreateTaskResult> {
  const response = await app.inject({
    method: "POST",
    url: "/v1/tasks",
    headers: { cookie, "idempotency-key": crypto.randomUUID() },
    payload: { repo: repo.fullName, prompt: "fix the bug" },
  });
  expect(response.statusCode).toBe(201);
  return CreateTaskResult.parse(response.json());
}

function log(runId: string, seq: number): RunEvent {
  return {
    runId,
    seq,
    ts: new Date().toISOString(),
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: "m" },
  };
}

function delta(runId: string, seq: number, fragment = "x"): RunEvent {
  return {
    runId,
    seq,
    ts: new Date().toISOString(),
    type: "message.delta",
    ephemeral: true,
    payload: { messageId: "t1", delta: fragment },
  };
}

function sequence(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function insertHistory(runId: string, seqs: number[] | number): Promise<void> {
  const payload = { level: "info", message: "m" };
  if (typeof seqs === "number") {
    await db.pool.query(
      `INSERT INTO run_events (run_id, seq, type, payload, created_at)
       SELECT $1, seq, 'log', $2, now() FROM generate_series(1, $3::int) AS event(seq)`,
      [runId, payload, seqs],
    );
  } else {
    await db.pool.query(
      `INSERT INTO run_events (run_id, seq, type, payload, created_at)
       SELECT $1, seq, 'log', $2, now() FROM unnest($3::bigint[]) AS event(seq)`,
      [runId, payload, seqs],
    );
  }
}

async function seedOverlap(runId: string): Promise<void> {
  await insertHistory(runId, 3);
  for (const event of [log(runId, 3), delta(runId, 4), log(runId, 5)]) {
    await appendEvent(cache.redis, event);
  }
}

const runStream = (runId: string) => `/v1/runs/${runId}/stream`;
const dashboardStream = "/v1/stream/runs";
const isRunEvent = (event: SseEvent) => event.event === "run-event";
const isStatus = (event: SseEvent) => event.event === "status";
const runEventIds = (events: SseEvent[]) => events.filter(isRunEvent).map(({ id }) => id);

async function expectThrough(stream: Awaited<ReturnType<typeof openStream>>, seq: number): Promise<void> {
  await stream.next((event) => isRunEvent(event) && event.id === seq);
}

it("multiplexes events for a run added after the task stream opened", async () => {
  const cookie = await login("Task multiplex");
  const created = await createRun(cookie);
  const stream = await openStream(`/v1/tasks/${created.taskId}/stream`, { cookie });
  await stream.next((event) => isStatus(event) && (event.data as StatusChange).runId === created.runId);

  const added = await app.inject({
    method: "POST",
    url: `/v1/tasks/${created.taskId}/runs`,
    headers: { cookie },
    payload: { model: "qwen/qwen4-35b-a3b" },
  });
  expect(added.statusCode).toBe(201);
  const addedRun = (added.json() as { runId: string }).runId;
  await stream.next((event) => isStatus(event) && (event.data as StatusChange).runId === addedRun);
  await appendEvent(cache.redis, log(addedRun, 1));
  await stream.next(
    (event) =>
      isRunEvent(event) && (event.data as RunEvent).runId === addedRun && (event.data as RunEvent).seq === 1,
  );
});

it("stitches history and the live tail without gaps or duplicates", async () => {
  const cookie = await login("Replay");
  const { runId } = await createRun(cookie);
  await seedOverlap(runId);
  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 5);
  expect(runEventIds(stream.events)).toEqual(sequence(5));
  expect(stream.events.find((event) => event.id === 4)?.data).toMatchObject({ type: "message.delta" });
  await appendEvent(cache.redis, log(runId, 6));
  await expectThrough(stream, 6);
  expect(runEventIds(stream.events)).toEqual(sequence(6));
});

it("resumes after Last-Event-ID", async () => {
  const cookie = await login("Resume");
  const { runId } = await createRun(cookie);
  await seedOverlap(runId);
  const stream = await openStream(`${runStream(runId)}?after=1`, { cookie, lastEventId: 3 });
  await expectThrough(stream, 5);
  expect(runEventIds(stream.events)).toEqual([4, 5]);
});

it("never sends an event out of order while history is loading", async () => {
  const cookie = await login("History");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, 1200);
  for (let seq = 1199; seq <= 1205; seq++) await appendEvent(cache.redis, log(runId, seq));

  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 1205);
  expect(runEventIds(stream.events)).toEqual(sequence(1205));
});

it("sends status changes and ends after a terminal status", async () => {
  const cookie = await login("Run status");
  const { runId } = await createRun(cookie);
  const stream = await openStream(runStream(runId), { cookie });
  expect(StatusChange.parse((await stream.next(isStatus)).data).status).toBe("QUEUED");
  await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
  expect(StatusChange.parse((await stream.next(isStatus)).data).status).toBe("PROVISIONING");
  await transition(db.pool, { runId, to: "FAILED" });
  expect(StatusChange.parse((await stream.next(isStatus)).data).status).toBe("FAILED");
  expect((await stream.next((event) => event.event === "end")).data).toEqual({});
  await expect.poll(() => stream.finished).toBe(true);
});

it("waits for Redis events newer than the recorded progress before sending end", async () => {
  const cookie = await login("Terminal watermark");
  const { runId } = await createRun(cookie);
  await appendEvent(cache.redis, log(runId, 1));
  const paused = deferred();
  const resume = deferred();
  const read = tailerRedis.xread.bind(tailerRedis);
  vi.spyOn(tailerRedis, "xread").mockImplementation(async (...args) => {
    if (args.includes(keys.runEvents(runId))) {
      paused.resolve();
      await resume.promise;
    }
    return read(...args);
  });
  const watermark = vi.spyOn(RunTailer.prototype, "latestSeq");
  try {
    const stream = await openStream(runStream(runId), { cookie });
    await expectThrough(stream, 1);
    await paused.promise;
    await appendEvent(cache.redis, log(runId, 2));
    await transition(db.pool, { runId, to: "FAILED" });
    await expect.poll(() => watermark.mock.calls.length, { timeout: 6000 }).toBeGreaterThanOrEqual(2);
    expect(stream.events.some(({ event }) => event === "end")).toBe(false);
    expect(runEventIds(stream.events)).toEqual([1]);

    resume.resolve();
    await expectThrough(stream, 2);
    await stream.next(({ event }) => event === "end");
    expect(runEventIds(stream.events)).toEqual([1, 2]);
  } finally {
    resume.resolve();
  }
});

it("closes without end on a failed terminal watermark read and lets the viewer resume", async () => {
  const cookie = await login("Unavailable watermark");
  const { runId } = await createRun(cookie);
  await appendEvent(cache.redis, log(runId, 1));
  vi.spyOn(RunTailer.prototype, "latestSeq").mockRejectedValueOnce(new Error("Redis read failed"));
  await transition(db.pool, { runId, to: "FAILED" });
  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 1);
  await expect.poll(() => stream.finished, { timeout: 5000 }).toBe(true);
  expect(stream.events.some(({ event }) => event === "end")).toBe(false);

  const resumed = await openStream(runStream(runId), { cookie, lastEventId: 1 });
  await resumed.next(({ event }) => event === "end");
  expect(runEventIds(resumed.events)).toEqual([]);
});

it("hides other users' runs", async () => {
  const alice = await login("Alice");
  const bob = await login("Bob");
  const { runId } = await createRun(alice);
  const response = await fetch(baseUrl + runStream(runId), { headers: { cookie: bob } });
  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
  expect(ApiError.parse(await response.json()).error).toBe("not_found");

  const own = await createRun(bob);
  const stream = await openStream(dashboardStream, { cookie: bob });
  expect(StatusChange.parse((await stream.next(isStatus)).data).runId).toBe(own.runId);
  await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
  await delay(500);
  expect(stream.events.filter(isStatus).map(({ data }) => StatusChange.parse(data).runId)).toEqual([
    own.runId,
  ]);
});

it("dashboard: snapshot then changes", async () => {
  const cookie = await login("Dashboard");
  const first = await createRun(cookie);
  const stream = await openStream(dashboardStream, { cookie });
  expect(StatusChange.parse((await stream.next(isStatus)).data)).toEqual({
    runId: first.runId,
    taskId: first.taskId,
    status: "QUEUED",
  });
  const second = await createRun(cookie);
  expect(StatusChange.parse((await stream.next(isStatus)).data)).toEqual({
    runId: second.runId,
    taskId: second.taskId,
    status: "QUEUED",
  });
  const cancelled = await app.inject({
    method: "POST",
    url: `/v1/runs/${second.runId}/cancel`,
    headers: { cookie },
  });
  expect(cancelled.statusCode).toBe(202);
  expect(StatusChange.parse((await stream.next(isStatus)).data)).toEqual({
    runId: second.runId,
    taskId: second.taskId,
    status: "CANCELLED",
  });
});

it.each([
  { name: "dashboard", url: () => dashboardStream },
  { name: "run", url: (runId: string) => runStream(runId) },
])("closes an open $name stream at JWT expiry and rejects reconnect", async ({ url }) => {
  const { runId } = await createRun(await login("Expiring"));
  const expiresAt = Math.floor(Date.now() / 1000) + 5;
  const token = await new SignJWT({ name: "Expiring" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("dev:expiring")
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(sessionSecret));
  const cookie = `${SESSION_COOKIE}=${token}`;
  const stream = await openStream(url(runId), { cookie });
  expect(StatusChange.parse((await stream.next(isStatus)).data).runId).toBe(runId);
  expect(stream.finished).toBe(false);
  await expect.poll(() => stream.finished, { timeout: 7000 }).toBe(true);
  expect(Date.now()).toBeGreaterThanOrEqual(expiresAt * 1000);

  const response = await app.inject({ method: "GET", url: url(runId), headers: { cookie } });
  expect(response.statusCode).toBe(401);
});

it("dashboard sends an untracked terminal run only once", async () => {
  const cookie = await login("Duplicate");
  const finished = await createRun(cookie);
  await transition(db.pool, { runId: finished.runId, to: "FAILED" });
  const marker = await createRun(cookie);
  const stream = await openStream(dashboardStream, { cookie });
  expect(StatusChange.parse((await stream.next(isStatus)).data).runId).toBe(marker.runId);

  const change = { runId: finished.runId, taskId: finished.taskId, status: "FAILED" };
  const notifyFinished = () =>
    db.pool.query("SELECT pg_notify('run_status', $1)", [
      JSON.stringify({ ...change, ownerId: "dev:duplicate" }),
    ]);
  const isFinished = (event: SseEvent) =>
    isStatus(event) && StatusChange.parse(event.data).runId === finished.runId;

  await notifyFinished();
  expect(StatusChange.parse((await stream.next(isFinished)).data)).toEqual(change);
  await notifyFinished();
  await transition(db.pool, { runId: marker.runId, to: "FAILED" });
  // The marker's frame follows the duplicate notification through LISTEN and the serialized reads.
  await stream.next((event) => isStatus(event) && StatusChange.parse(event.data).runId === marker.runId);
  expect(stream.events.filter(isFinished)).toHaveLength(1);
});

it("dashboard signals resync for runs created and finished during a LISTEN outage", async () => {
  const cookie = await login("Dashboard Reconnect");
  const { runId, taskId } = await createRun(cookie);
  const stream = await openStream(dashboardStream, { cookie });
  const isOwnStatus = (event: SseEvent) => isStatus(event) && StatusChange.parse(event.data).runId === runId;
  expect(StatusChange.parse((await stream.next(isOwnStatus)).data).status).toBe("QUEUED");

  const resume = deferred();
  const start = PostgresListener.prototype.start;
  const reconnect = vi.spyOn(PostgresListener.prototype, "start").mockImplementation(async function (
    this: PostgresListener,
  ) {
    await resume.promise;
    await start.call(this);
  });
  try {
    const { rows } = await db.pool.query<{ terminated: boolean }>(
      `SELECT pg_terminate_backend(pid, 500) AS terminated FROM pg_stat_activity
        WHERE application_name = 'api-status' AND query = 'LISTEN "run_status"'`,
    );
    expect(rows).toEqual([{ terminated: true }]);
    await expect.poll(() => reconnect.mock.calls.length, { timeout: 5000 }).toBe(1);
    await transition(db.pool, { runId, to: "FAILED" });
    const missed = await createRun(cookie);
    await transition(db.pool, { runId: missed.runId, to: "FAILED" });
    resume.resolve();
    await stream.next(({ event }) => event === SSE_EVENTS.dashboardResync);
    const response = await app.inject({ method: "GET", url: "/v1/tasks", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const task = TaskList.parse(response.json()).items.find(({ id }) => id === missed.taskId);
    expect(task?.latestRun).toMatchObject({ id: missed.runId, status: "FAILED" });

    const failed = await stream.next(
      (event) => isOwnStatus(event) && StatusChange.parse(event.data).status === "FAILED",
    );
    expect(StatusChange.parse(failed.data)).toEqual({ runId, taskId, status: "FAILED" });
    expect(stream.finished).toBe(false);
  } finally {
    resume.resolve();
  }
});

it("one Redis reader for many viewers", async () => {
  const cookie = await login("Many viewers");
  const runs = await Promise.all(sequence(4).map(() => createRun(cookie)));
  const streams = await Promise.all(
    runs.flatMap(({ runId }) => sequence(3).map(() => openStream(runStream(runId), { cookie }))),
  );
  await Promise.all(streams.map((stream) => stream.next(isStatus)));
  const clients = await cache.redis.client("LIST");
  if (typeof clients !== "string") throw new Error("CLIENT LIST did not return text");
  expect(clients.match(/\bname=api-tailer(?=\s|$)/g)).toHaveLength(1);
  for (const stream of streams) stream.close();
});

it("takes events newer than the Redis window start from Redis even if Postgres has a gap", async () => {
  const cookie = await login("Gap");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, [1, 3]);
  for (const seq of [2, 3, 4]) await appendEvent(cache.redis, log(runId, seq));
  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 4);
  expect(runEventIds(stream.events)).toEqual(sequence(4));
});

it("includes events already persisted within and beyond the Redis snapshot", async () => {
  const cookie = await login("Persist first");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, [1, 3, 5]);
  await appendEvent(cache.redis, delta(runId, 2));
  await appendEvent(cache.redis, delta(runId, 4));
  await transition(db.pool, { runId, to: "FAILED" });
  const stream = await openStream(runStream(runId), { cookie });
  await stream.next(({ event }) => event === "end");
  expect(runEventIds(stream.events)).toEqual([1, 2, 3, 4, 5]);
});

it("recovers history persisted and trimmed between the first history read and the Redis snapshot", async () => {
  const cookie = await login("Late persistence");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, [1, 3]);
  for (const seq of [2, 3, 4]) await appendEvent(cache.redis, log(runId, seq));
  const watch = RunTailer.prototype.watch;
  vi.spyOn(RunTailer.prototype, "watch").mockImplementation(function (this: RunTailer, ...args) {
    const subscription = watch.apply(this, args);
    return {
      ...subscription,
      async backlog() {
        await insertHistory(runId, [2]);
        await cache.redis.xtrim(keys.runEvents(runId), "MAXLEN", 1);
        return subscription.backlog();
      },
    };
  });

  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 4);
  expect(runEventIds(stream.events)).toEqual([1, 2, 3, 4]);
});

it("orders a trimmed delta already buffered by the tailer before newer durable history", async () => {
  const cookie = await login("Buffered history");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, [1, 3]);
  await appendEvent(cache.redis, log(runId, 1));
  const fast = await openStream(runStream(runId), { cookie });
  await expectThrough(fast, 1);

  const watch = RunTailer.prototype.watch;
  vi.spyOn(RunTailer.prototype, "watch").mockImplementation(function (this: RunTailer, ...args) {
    const subscription = watch.apply(this, args);
    return {
      ...subscription,
      async backlog() {
        await appendEvent(cache.redis, delta(runId, 2));
        await appendEvent(cache.redis, log(runId, 3));
        await appendEvent(cache.redis, log(runId, 4));
        await expectThrough(fast, 4);
        await cache.redis.xtrim(keys.runEvents(runId), "MAXLEN", 1);
        return subscription.backlog();
      },
    };
  });

  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 4);
  expect(runEventIds(stream.events)).toEqual([1, 2, 3, 4]);
});

it("uses Postgres alone when the live stream has expired", async () => {
  const cookie = await login("Expired");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, 5);
  await transition(db.pool, { runId, to: "FAILED" });
  expect(await cache.redis.exists(keys.runEvents(runId))).toBe(0);
  const stream = await openStream(runStream(runId), { cookie });
  await stream.next((event) => event.event === "end");
  expect(runEventIds(stream.events)).toEqual(sequence(5));
});

it("a late duplicate in Redis does not hide anything", async () => {
  const cookie = await login("Duplicate");
  const { runId } = await createRun(cookie);
  for (const seq of [1, 2, 3, 2]) await appendEvent(cache.redis, log(runId, seq));
  const entries = await cache.redis.xrange(keys.runEvents(runId), "-", "+");
  expect(entries.map(([id]) => id)).toEqual(["1-0", "2-0", "3-0"]);
  const stream = await openStream(runStream(runId), { cookie });
  await expectThrough(stream, 3);
  expect(runEventIds(stream.events)).toEqual(sequence(3));
});

it("a duplicate cannot sit at the front after trimming", async () => {
  const cookie = await login("Trimmed");
  const { runId } = await createRun(cookie);
  await insertHistory(runId, 6000);
  const key = keys.runEvents(runId);
  for (let start = 1; start <= 6000; start += 500) {
    const writes = cache.redis.pipeline();
    for (let seq = start; seq < start + 500; seq++) {
      writes.xadd(
        key,
        "MAXLEN",
        "~",
        RUN_STREAM_MAXLEN,
        `${seq}-0`,
        "seq",
        seq,
        "data",
        JSON.stringify(log(runId, seq)),
      );
    }
    const results = await writes.exec();
    expect(results).toHaveLength(500);
    expect(results?.every(([err]) => err === null)).toBe(true);
  }
  expect(await cache.redis.xlen(key)).toBeLessThan(6000);
  const stream = await openStream(`${runStream(runId)}?after=0`, { cookie });
  await expectThrough(stream, 6000);
  expect(runEventIds(stream.events)).toEqual(sequence(6000));
});

it("a viewer resuming far ahead does not hide events from others", async () => {
  const cookie = await login("Ahead");
  const { runId } = await createRun(cookie);
  for (const seq of sequence(5)) await appendEvent(cache.redis, log(runId, seq));
  const ahead = await openStream(runStream(runId), { cookie, lastEventId: 1000 });
  await ahead.next(isStatus);
  await expect
    .poll(
      async () => {
        const clients = await cache.redis.client("LIST");
        return typeof clients === "string" && /^.*\bname=api-tailer\s.*\bcmd=xread\b/m.test(clients);
      },
      { timeout: 3000 },
    )
    .toBe(true);

  const stream = await openStream(`${runStream(runId)}?after=0`, { cookie });
  await expectThrough(stream, 5);
  for (let seq = 6; seq <= 10; seq++) await appendEvent(cache.redis, log(runId, seq));
  await expectThrough(stream, 10);
  expect(runEventIds(stream.events)).toEqual(sequence(10));
  expect(runEventIds(ahead.events)).toEqual([]);
  expect(ahead.finished).toBe(false);
});

it("counts unsent replay batches against a slow viewer's live buffer limit", async () => {
  const cookie = await login("Slow replay");
  const { runId } = await createRun(cookie);
  await appendEvent(cache.redis, log(runId, 1));
  const logInstance = createLogger("test");
  logInstance.level = "silent";
  const tailer = new RunTailer(createRedis(cache.url, "test-slow-tailer"), logInstance, { blockMs: 50 });
  let releaseBacklog: (() => void) | undefined;
  const backlogDrained = new Promise<void>((resolve) => {
    releaseBacklog = resolve;
  });
  let releaseDrain: (() => void) | undefined;
  const drained = new Promise<void>((resolve) => {
    releaseDrain = resolve;
  });
  let overflowed = false;
  const slow = tailer.watch(runId, 0, () => {
    overflowed = true;
    releaseDrain?.();
  });
  const fast = tailer.watch(runId, 0);
  const slowSeen: number[] = [];
  const fastSeen: number[] = [];
  tailer.start();
  const replaying = slow.flush(
    ({ seq }) => slowSeen.push(seq),
    () => (slowSeen.at(-1) === 1 ? backlogDrained : drained),
  );
  try {
    await fast.flush(({ seq }) => fastSeen.push(seq));
    await expect.poll(() => slowSeen.at(-1)).toBe(1);
    const fragment = "x".repeat(64 * 1024);
    for (let seq = 2; seq <= 41; seq++) await appendEvent(cache.redis, delta(runId, seq, fragment));
    await expect.poll(() => fastSeen.at(-1)).toBe(41);
    releaseBacklog?.();
    await expect.poll(() => slowSeen.at(-1)).toBe(2);
    for (let seq = 42; seq <= 81; seq++) await appendEvent(cache.redis, delta(runId, seq, fragment));
    await expect.poll(() => overflowed, { timeout: 5000 }).toBe(true);
    await replaying;
    await expect.poll(() => fastSeen.at(-1), { timeout: 5000 }).toBe(81);
    expect(slowSeen).toEqual([1, 2]);
    expect(fastSeen).toEqual(sequence(81));
  } finally {
    slow.close();
    fast.close();
    releaseBacklog?.();
    releaseDrain?.();
    await Promise.all([replaying, tailer.stop()]);
  }
});

it("merges a trimmed buffered delta and overlapping events with the Redis backlog", async () => {
  const cookie = await login("Buffered replay");
  const { runId } = await createRun(cookie);
  await appendEvent(cache.redis, log(runId, 1));
  const logger = createLogger("test");
  logger.level = "silent";
  const tailer = new RunTailer(createRedis(cache.url, "test-buffered-replay"), logger, { blockMs: 50 });
  const fast = tailer.watch(runId, 0);
  const fastSeen: number[] = [];
  const slowSeen: number[] = [];
  tailer.start();
  const slow = tailer.watch(runId, 1);
  try {
    await fast.flush(({ seq }) => fastSeen.push(seq));
    await appendEvent(cache.redis, delta(runId, 2));
    await appendEvent(cache.redis, log(runId, 3));
    await expect.poll(() => fastSeen.at(-1)).toBe(3);
    await cache.redis.xtrim(keys.runEvents(runId), "MAXLEN", 1);
    await slow.flush(({ seq }) => slowSeen.push(seq));
    await appendEvent(cache.redis, log(runId, 4));
    await expect.poll(() => slowSeen.at(-1)).toBe(4);
    expect(slowSeen).toEqual([2, 3, 4]);
  } finally {
    slow.close();
    fast.close();
    await tailer.stop();
  }
});

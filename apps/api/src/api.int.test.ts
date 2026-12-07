import {
  ApiError,
  CancelResult,
  CreateTaskResult,
  Me,
  MODEL_CATALOG,
  RepoList,
  RetryResult,
  RunEvent,
  RunEventPage,
  RunView,
  TaskDetailView,
  TaskList,
} from "@ca/contracts";
import { transition } from "@ca/db";
import { startTestDb, type TestDb } from "@ca/db/testing";
import { type BlobStore, createLogger, createRedis, MemoryBlobStore } from "@ca/server-kit";
import { startTestRedis, type TestRedis } from "@ca/server-kit/testing";
import type { FastifyInstance } from "fastify";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "./app.ts";

const repo = { fullName: "acme/sample-repo", installationId: 42, defaultBranch: "main" };
const taskBody = { repo: repo.fullName, prompt: "fix the bug" };
const blobs: BlobStore = new MemoryBlobStore();
let db: TestDb;
let cache: TestRedis;
let app: FastifyInstance;

beforeAll(async () => {
  db = await startTestDb();
  cache = await startTestRedis();
  const log = createLogger("test");
  log.level = "silent";
  app = await buildApp({
    pool: db.pool,
    databaseUrl: db.url,
    redis: cache.redis,
    tailerRedis: createRedis(cache.url, "api-tailer"),
    blobs,
    log,
    config: {
      sessionSecret: "s".repeat(40),
      cookieSecure: false,
      enableDevLogin: true,
      agentModel: "claude-opus-5-5",
      agentModels: MODEL_CATALOG.filter(({ id }) =>
        [
          "claude-opus-5-5",
          "qwen/qwen4-35b-a3b",
          "deepseek/deepseek-v4.1-flash",
          "google/gemma-4-26b-a4b-it",
          "openai/gpt-oss-120b",
        ].includes(id),
      ),
      devRepos: [repo],
    },
  });
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await Promise.all([db?.stop(), cache?.stop()]);
  }
});

async function login(name: string): Promise<string> {
  const response = await app.inject({ method: "POST", url: "/v1/auth/dev-login", payload: { name } });
  expect(response.statusCode).toBe(200);
  expect(Me.parse(response.json()).name).toBe(name);
  const cookieHeader = response.headers["set-cookie"];
  if (typeof cookieHeader !== "string") throw new Error("login did not set a session cookie");
  expect(cookieHeader).toMatch(/; Max-Age=604800(?:;|$)/i);
  expect(cookieHeader).toMatch(/; Path=\/(?:;|$)/i);
  expect(cookieHeader).toMatch(/; HttpOnly(?:;|$)/i);
  expect(cookieHeader).toMatch(/; SameSite=Lax(?:;|$)/i);
  const [cookie] = cookieHeader.split(";");
  if (!cookie?.startsWith("ca_session=")) throw new Error("login set an unexpected cookie");
  return cookie;
}

function postTask(cookie: string, key: string | null, payload: object = taskBody) {
  return app.inject({
    method: "POST",
    url: "/v1/tasks",
    headers: key === null ? { cookie } : { cookie, "idempotency-key": key },
    payload,
  });
}

async function createTask(cookie: string): Promise<CreateTaskResult> {
  const response = await postTask(cookie, uuidv7());
  expect(response.statusCode).toBe(201);
  const task = CreateTaskResult.parse(response.json());
  expect(task.replay).toBe(false);
  return task;
}

function expectError(
  response: { statusCode: number; json(): unknown },
  statusCode: number,
  code: string,
): string {
  expect(response.statusCode).toBe(statusCode);
  const { error, message } = ApiError.parse(response.json());
  expect(error).toBe(code);
  return message;
}

it("dev login sets a session and /v1/me returns the user", async () => {
  const cookie = await login("Sample User");
  const response = await app.inject({ url: "/v1/me", headers: { cookie } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ id: "dev:sample%20user", name: "Sample User" });
  expectError(await app.inject({ url: "/v1/me" }), 401, "unauthorized");

  const [header, payload, signature] = cookie.split(".");
  if (!header || !payload || !signature) throw new Error("session cookie does not contain a JWT");
  const tampered = `${header}.${payload}.${signature.startsWith("a") ? "b" : "a"}${signature.slice(1)}`;
  expectError(await app.inject({ url: "/v1/me", headers: { cookie: tampered } }), 401, "unauthorized");

  const logout = await app.inject({ method: "POST", url: "/v1/auth/logout", headers: { cookie } });
  expect(logout.statusCode).toBe(204);
  expect(logout.headers["set-cookie"]).toMatch(/^ca_session=;/);
});

it("exposes readiness and Prometheus metrics without recording operational scrapes as HTTP traffic", async () => {
  const ready = await app.inject({ url: "/readyz" });
  expect(ready.statusCode).toBe(200);
  expect(ready.json()).toEqual({ ok: true, checks: { postgres: true, redis: true, statusBus: true } });

  const response = await app.inject({ url: "/metrics" });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("text/plain");
  expect(response.body).toContain("# TYPE ca_http_requests_total counter");
  expect(response.body).not.toContain('route="/readyz"');
  expect(response.body).not.toContain('route="/metrics"');
});

it("persists a root traceparent when creating a run", async () => {
  const cookie = await login("Tracing");
  const created = await createTask(cookie);
  const { rows } = await db.pool.query<{ traceParent: string | null }>(
    `SELECT trace_parent AS "traceParent" FROM runs WHERE id = $1`,
    [created.runId],
  );
  expect(rows[0]?.traceParent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
});

it("creating a task is idempotent per key", async () => {
  const cookie = await login("Idempotency");
  const key = uuidv7();
  const first = await postTask(cookie, key);
  expect(first.statusCode).toBe(201);
  const task = CreateTaskResult.parse(first.json());
  expect(task.replay).toBe(false);
  const second = await postTask(cookie, key);
  expect(second.statusCode).toBe(200);
  expect(CreateTaskResult.parse(second.json())).toEqual({ ...task, replay: true });

  const { rows } = await db.pool.query<{ tasks: number; runs: number }>(
    `SELECT count(DISTINCT t.id) AS tasks, count(r.id) AS runs
       FROM tasks t JOIN runs r ON r.task_id = t.id WHERE t.owner_id = $1`,
    ["dev:idempotency"],
  );
  expect(rows).toEqual([{ tasks: 1, runs: 1 }]);
  const another = await createTask(cookie);
  expect(another.taskId).not.toBe(task.taskId);
  expect(another.runId).not.toBe(task.runId);
  expectError(await postTask(cookie, null), 400, "invalid_request");
  expectError(await postTask(cookie, "garbage"), 400, "invalid_request");
});

it("fans one task out to distinct allowed models atomically and validates the allowlist", async () => {
  const cookie = await login("Fanout");
  const payload = {
    ...taskBody,
    models: ["qwen/qwen4-35b-a3b", "deepseek/deepseek-v4.1-flash"],
  };
  const response = await postTask(cookie, uuidv7(), payload);
  expect(response.statusCode).toBe(201);
  const created = CreateTaskResult.parse(response.json());
  expect(created.runIds).toHaveLength(2);
  expect(created.runId).toBe(created.runIds[0]);

  const detail = await app.inject({ url: `/v1/tasks/${created.taskId}`, headers: { cookie } });
  expect(detail.statusCode).toBe(200);
  const task = TaskDetailView.parse(detail.json());
  expect(task.models).toEqual(payload.models);
  expect(task.runs.map((run) => [run.model, run.attempt])).toEqual([
    ["qwen/qwen4-35b-a3b", 1],
    ["deepseek/deepseek-v4.1-flash", 1],
  ]);

  const list = await app.inject({ url: "/v1/tasks", headers: { cookie } });
  expect(TaskList.parse(list.json()).items.find(({ id }) => id === created.taskId)?.models).toEqual(
    payload.models,
  );

  expect(
    expectError(
      await postTask(cookie, uuidv7(), {
        ...payload,
        models: ["qwen/qwen4-35b-a3b", "mistralai/mistral-small-2603"],
      }),
      400,
      "invalid_request",
    ),
  ).toContain("not enabled");
  expectError(
    await postTask(cookie, uuidv7(), { ...payload, models: Array(5).fill("qwen/qwen4-35b-a3b") }),
    400,
    "invalid_request",
  );

  const models = await app.inject({ url: "/v1/models", headers: { cookie } });
  expect(models.statusCode).toBe(200);
  expect(models.json().configuredDefault).toBe("claude-opus-5-5");
  expect(models.json().items.map((item: { id: string }) => item.id)).toEqual([
    "qwen/qwen4-35b-a3b",
    "deepseek/deepseek-v4.1-flash",
    "google/gemma-4-26b-a4b-it",
    "openai/gpt-oss-120b",
    "claude-opus-5-5",
  ]);
});

it("adds another model run and retries one run in its own model lineage", async () => {
  const cookie = await login("Lineage");
  const createKey = uuidv7();
  const createResponse = await postTask(cookie, createKey);
  expect(createResponse.statusCode).toBe(201);
  const created = CreateTaskResult.parse(createResponse.json());
  const headers = { cookie };
  const added = await app.inject({
    method: "POST",
    url: `/v1/tasks/${created.taskId}/runs`,
    headers,
    payload: { model: "qwen/qwen4-35b-a3b" },
  });
  expect(added.statusCode).toBe(201);
  const addedRun = RetryResult.parse(added.json()).runId;

  const replayed = await postTask(cookie, createKey);
  expect(CreateTaskResult.parse(replayed.json()).runIds).toEqual(created.runIds);

  for (const model of ["deepseek/deepseek-v4.1-flash", "google/gemma-4-26b-a4b-it"]) {
    const response = await app.inject({
      method: "POST",
      url: `/v1/tasks/${created.taskId}/runs`,
      headers,
      payload: { model },
    });
    expect(response.statusCode).toBe(201);
  }
  expectError(
    await app.inject({
      method: "POST",
      url: `/v1/tasks/${created.taskId}/runs`,
      headers,
      payload: { model: "openai/gpt-oss-120b" },
    }),
    409,
    "conflict",
  );

  expectError(
    await app.inject({
      method: "POST",
      url: `/v1/tasks/${created.taskId}/runs`,
      headers,
      payload: { model: "qwen/qwen4-35b-a3b" },
    }),
    409,
    "conflict",
  );
  expectError(
    await app.inject({ method: "POST", url: `/v1/runs/${addedRun}/retry`, headers }),
    409,
    "conflict",
  );

  await transition(db.pool, { runId: addedRun, to: "FAILED" });
  const retry = await app.inject({ method: "POST", url: `/v1/runs/${addedRun}/retry`, headers });
  expect(retry.statusCode).toBe(201);
  const retryRun = RetryResult.parse(retry.json()).runId;
  const detail = await app.inject({ url: `/v1/tasks/${created.taskId}`, headers });
  const runs = TaskDetailView.parse(detail.json()).runs;
  expect(runs.find(({ id }) => id === retryRun)).toMatchObject({ attempt: 2, model: "qwen/qwen4-35b-a3b" });
  expect(runs.find(({ id }) => id === created.runId)).toMatchObject({ attempt: 1, model: "claude-opus-5-5" });
});

it("rejects a task-wide retry while any newer attempt is active", async () => {
  const cookie = await login("Atomic retry");
  const response = await postTask(cookie, uuidv7(), {
    ...taskBody,
    models: ["claude-opus-5-5", "qwen/qwen4-35b-a3b"],
  });
  const created = CreateTaskResult.parse(response.json());
  const [claudeRun, qwenRun] = created.runIds;
  if (!claudeRun || !qwenRun) throw new Error("fan-out setup did not create two runs");
  await transition(db.pool, { runId: claudeRun, to: "FAILED" });
  await transition(db.pool, { runId: qwenRun, to: "FAILED" });
  await db.pool.query(
    `INSERT INTO runs (id, task_id, attempt, model)
     VALUES ($1, $2, 2, 'qwen/qwen4-35b-a3b')`,
    [uuidv7(), created.taskId],
  );

  expectError(
    await app.inject({ method: "POST", url: `/v1/tasks/${created.taskId}/retry`, headers: { cookie } }),
    409,
    "conflict",
  );
  const detail = await app.inject({ url: `/v1/tasks/${created.taskId}`, headers: { cookie } });
  const runs = TaskDetailView.parse(detail.json()).runs;
  expect(runs.filter((run) => run.model === "claude-opus-5-5").map((run) => run.attempt)).toEqual([1]);
});

it("treats a legacy null model as the configured default when adding models", async () => {
  const cookie = await login("Legacy model");
  const created = await createTask(cookie);
  await db.pool.query(`UPDATE runs SET model = NULL WHERE id = $1`, [created.runId]);
  const headers = { cookie };
  expectError(
    await app.inject({
      method: "POST",
      url: `/v1/tasks/${created.taskId}/runs`,
      headers,
      payload: { model: "claude-opus-5-5" },
    }),
    409,
    "conflict",
  );
});

it("rejects repos that are not configured", async () => {
  const cookie = await login("Repos");
  const repos = await app.inject({ url: "/v1/repos", headers: { cookie } });
  expect(repos.statusCode).toBe(200);
  expect(RepoList.parse(repos.json())).toEqual({
    items: [{ fullName: repo.fullName, defaultBranch: "main" }],
  });
  expectError(await app.inject({ url: "/v1/repos" }), 401, "unauthorized");
  expectError(
    await postTask(cookie, uuidv7(), { ...taskBody, repo: "acme/private" }),
    403,
    "repo_not_allowed",
  );
  expect(
    expectError(await postTask(cookie, uuidv7(), { ...taskBody, prompt: "" }), 400, "invalid_request"),
  ).toContain("prompt");
  expect(
    expectError(await postTask(cookie, uuidv7(), { ...taskBody, prompt: "a\0b" }), 400, "invalid_request"),
  ).toContain("NUL character");
});

it("lists my tasks newest first with keyset pagination", async () => {
  const cookie = await login("Pagination");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await createTask(cookie)).taskId);
  async function list(cursor?: string) {
    const url = cursor ? `/v1/tasks?limit=2&cursor=${cursor}` : "/v1/tasks?limit=2";
    const response = await app.inject({ url, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    return TaskList.parse(response.json());
  }
  const first = await list();
  expect(first.items).toHaveLength(2);
  if (!first.nextCursor) throw new Error("first task page is missing its cursor");
  const second = await list(first.nextCursor);
  if (!second.nextCursor) throw new Error("second task page is missing its cursor");
  const third = await list(second.nextCursor);
  expect(third.nextCursor).toBeNull();
  const items = [...first.items, ...second.items, ...third.items];
  expect(items.map((task) => task.id)).toEqual(ids.reverse());
  expect(items.map((task) => task.latestRun.status)).toEqual(Array(5).fill("QUEUED"));
  expectError(
    await app.inject({ url: "/v1/tasks?limit=51&cursor=garbage", headers: { cookie } }),
    400,
    "invalid_request",
  );
});

it("never shows another user's tasks or runs", async () => {
  const alice = await login("Alice");
  const bob = await login("Bob");
  const { taskId, runId } = await createTask(alice);
  const headers = { cookie: bob };
  for (const url of [
    `/v1/tasks/${taskId}`,
    `/v1/runs/${runId}`,
    `/v1/runs/${runId}/events`,
    `/v1/runs/${runId}/diff`,
  ]) {
    expectError(await app.inject({ url, headers }), 404, "not_found");
  }
  for (const url of [`/v1/runs/${runId}/cancel`, `/v1/tasks/${taskId}/retry`]) {
    expectError(await app.inject({ method: "POST", url, headers }), 404, "not_found");
  }
  const list = await app.inject({ url: "/v1/tasks", headers });
  expect(list.statusCode).toBe(200);
  expect(TaskList.parse(list.json())).toEqual({ items: [], nextCursor: null });
});

it("cancel is idempotent for queued, provisioning and running runs and refuses finalization", async () => {
  const cookie = await login("Cancellation");
  const headers = { cookie };
  const cancel = (runId: string) => app.inject({ method: "POST", url: `/v1/runs/${runId}/cancel`, headers });

  const queued = await createTask(cookie);
  const cancelled = await cancel(queued.runId);
  expect(cancelled.statusCode).toBe(202);
  expect(CancelResult.parse(cancelled.json()).status).toBe("CANCELLED");
  const runResponse = await app.inject({ url: `/v1/runs/${queued.runId}`, headers });
  expect(runResponse.statusCode).toBe(200);
  const run = RunView.parse(runResponse.json());
  expect(run.status).toBe("CANCELLED");
  expect(z.iso.datetime().safeParse(run.finishedAt).success).toBe(true);
  expect((await cancel(queued.runId)).json()).toEqual({ status: "CANCELLED" });

  const provisioning = await createTask(cookie);
  await transition(db.pool, { runId: provisioning.runId, to: "PROVISIONING", set: { workerId: "w" } });
  const cancelling = await cancel(provisioning.runId);
  expect(cancelling.statusCode).toBe(202);
  expect(CancelResult.parse(cancelling.json()).status).toBe("CANCELLING");

  const repeated = await cancel(provisioning.runId);
  expect(repeated.statusCode).toBe(202);
  expect(repeated.json()).toEqual({ status: "CANCELLING" });

  const running = await createTask(cookie);
  await transition(db.pool, { runId: running.runId, to: "PROVISIONING" });
  await transition(db.pool, { runId: running.runId, to: "RUNNING" });
  expect((await cancel(running.runId)).json()).toEqual({ status: "CANCELLING" });

  const { runId } = await createTask(cookie);
  await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
  await transition(db.pool, { runId, to: "RUNNING" });
  await transition(db.pool, { runId, to: "FINALIZING" });
  expect(expectError(await cancel(runId), 409, "conflict")).toBe("run is FINALIZING");
  await transition(db.pool, { runId, to: "SUCCEEDED" });
  expectError(await cancel(runId), 409, "conflict");
});

it("retry needs a finished latest attempt", async () => {
  const cookie = await login("Retry");
  const { taskId, runId } = await createTask(cookie);
  const headers = { cookie };
  const retry = () => app.inject({ method: "POST", url: `/v1/tasks/${taskId}/retry`, headers });
  expect(expectError(await retry(), 409, "conflict")).toBe("the latest attempt is still QUEUED");

  await transition(db.pool, { runId, to: "FAILED" });
  const response = await retry();
  expect(response.statusCode).toBe(201);
  const retried = RetryResult.parse(response.json());
  const detail = await app.inject({ url: `/v1/tasks/${taskId}`, headers });
  expect(detail.statusCode).toBe(200);
  expect(
    TaskDetailView.parse(detail.json()).runs.map(({ id, attempt, status }) => ({ id, attempt, status })),
  ).toEqual([
    { id: runId, attempt: 1, status: "FAILED" },
    { id: retried.runId, attempt: 2, status: "QUEUED" },
  ]);
  expectError(await retry(), 409, "conflict");
});

it("pages persisted events", async () => {
  const cookie = await login("Events");
  const { runId } = await createTask(cookie);
  const headers = { cookie };
  const payload = { level: "info", message: "m" };
  await db.pool.query(
    `INSERT INTO run_events (run_id, seq, type, payload, created_at)
     SELECT $1, seq, 'log', $2, now() FROM unnest($3::bigint[]) AS event(seq)`,
    [runId, payload, [1, 2, 3, 5, 8]],
  );

  const first = await app.inject({ url: `/v1/runs/${runId}/events?after=0&limit=3`, headers });
  expect(first.statusCode).toBe(200);
  const firstPage = RunEventPage.parse(first.json());
  expect(firstPage.items.map((item) => RunEvent.parse(item).seq)).toEqual([1, 2, 3]);
  expect(firstPage.items[0]).toMatchObject({ runId, type: "log", ephemeral: false, payload });
  expect(firstPage.nextAfter).toBe(3);

  const second = await app.inject({ url: `/v1/runs/${runId}/events?after=3&limit=3`, headers });
  expect(second.statusCode).toBe(200);
  const secondPage = RunEventPage.parse(second.json());
  expect(secondPage.items.map((item) => RunEvent.parse(item).seq)).toEqual([5, 8]);
  expect(secondPage.nextAfter).toBeNull();
  expectError(
    await app.inject({ url: `/v1/runs/${runId}/events?after=-1`, headers }),
    400,
    "invalid_request",
  );
  expectError(await app.inject({ url: "/v1/runs/garbage/events", headers }), 400, "invalid_request");
  expectError(await app.inject({ url: "/v1/runs/%ZZ/events", headers }), 400, "invalid_request");
  expectError(
    await app.inject({ url: `/v1/runs/${"x".repeat(101)}/events`, headers }),
    400,
    "invalid_request",
  );
});

it("serves the diff of my run", async () => {
  const cookie = await login("Diff");
  const { runId } = await createTask(cookie);
  const url = `/v1/runs/${runId}/diff`;
  const headers = { cookie };
  expect(expectError(await app.inject({ url, headers }), 404, "not_found")).toBe("this run has no diff");

  const key = `diff/${runId}`;
  const diff = "diff --git a/x b/x";
  await db.pool.query("UPDATE runs SET diff_object_key = $1 WHERE id = $2", [key, runId]);
  await blobs.put(key, diff, "text/x-diff");
  const response = await app.inject({ url, headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toBe("text/x-diff; charset=utf-8");
  expect(response.body).toBe(diff);
});

it("/healthz needs no session", async () => {
  const response = await app.inject({ url: "/healthz" });
  expect(response.statusCode).toBe(200);
  expect(z.object({ ok: z.literal(true) }).parse(response.json())).toEqual({ ok: true });
});

it("answers malformed JSON with 400, not 500", async () => {
  const cookie = await login("json");
  const res = await app.inject({
    method: "POST",
    url: "/v1/tasks",
    headers: { cookie, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    payload: "{not json",
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: "invalid_request" });
});

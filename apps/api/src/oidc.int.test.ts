import { ApiError, CancelResult, CreateTaskResult, Me, RepoList } from "@ca/contracts";
import { startTestDb, type TestDb } from "@ca/db/testing";
import { createLogger, createRedis, MemoryBlobStore } from "@ca/server-kit";
import { startTestRedis, type TestRedis } from "@ca/server-kit/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { startOidcIssuer } from "./fixtures/oidc-issuer.ts";

const repo = { fullName: "acme/sample-repo", installationId: 42, defaultBranch: "main" };
let db: TestDb;
let cache: TestRedis;
let issuer: Awaited<ReturnType<typeof startOidcIssuer>>;
let app: FastifyInstance;
let url: string;

beforeAll(async () => {
  await Promise.all([
    startTestDb().then((started) => {
      db = started;
    }),
    startTestRedis().then((started) => {
      cache = started;
    }),
    startOidcIssuer().then((started) => {
      issuer = started;
    }),
  ]);
  const log = createLogger("oidc-api-test");
  log.level = "silent";
  app = await buildApp({
    pool: db.pool,
    databaseUrl: db.url,
    redis: cache.redis,
    tailerRedis: createRedis(cache.url, "oidc-api-tailer"),
    blobs: new MemoryBlobStore(),
    log,
    config: {
      sessionSecret: "s".repeat(40),
      cookieSecure: false,
      enableDevLogin: false,
      oidc: issuer,
      devRepos: [repo],
      writesPerMinute: 3,
      ssePerOwner: 1,
    },
  });
  url = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await Promise.all([db?.stop(), cache?.stop(), issuer?.close()]);
  }
});

function exchange(token: string) {
  return fetch(`${url}/v1/auth/oidc`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "sec-fetch-site": "same-origin" },
  });
}

async function login(sub: string) {
  const response = await exchange(await issuer.sign({ sub, name: sub }));
  expect(response.status).toBe(200);
  const cookieHeader = response.headers.get("set-cookie");
  expect(cookieHeader).toMatch(/^ca_session=.*; HttpOnly; SameSite=Lax$/);
  const cookie = cookieHeader?.split(";")[0];
  if (!cookie) throw new Error("missing OIDC session cookie");
  return { ...Me.parse(await response.json()), cookie };
}

function postTask(cookie: string) {
  return fetch(`${url}/v1/tasks`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ repo: repo.fullName, prompt: "Fix the sample bug" }),
  });
}

async function grant(id: string, installationId = repo.installationId) {
  await db.pool.query(
    "INSERT INTO repo_grants (owner_id, repo_full_name, installation_id) VALUES ($1, $2, $3)",
    [id, repo.fullName, installationId],
  );
}

it("exchanges a locally signed token for a session and requires an exact repo grant", async () => {
  const fail = await exchange(await issuer.sign({ aud: "unrelated-app" }));
  expect(fail.status).toBe(401);
  expect(fail.headers.get("set-cookie")).toBeNull();

  const { cookie, id, name } = await login("alice");
  const headers = { cookie };
  const me = await fetch(`${url}/v1/me`, { headers });
  expect(me.status).toBe(200);
  expect(Me.parse(await me.json())).toEqual({ id, name });

  await grant(id, repo.installationId + 1);
  const repos = await fetch(`${url}/v1/repos`, { headers });
  expect(RepoList.parse(await repos.json())).toEqual({ items: [] });
  const denied = await postTask(cookie);
  expect(denied.status).toBe(403);
  expect(ApiError.parse(await denied.json()).error).toBe("repo_not_allowed");

  await grant(id);
  const allowedRepos = await fetch(`${url}/v1/repos`, { headers });
  expect(RepoList.parse(await allowedRepos.json())).toEqual({
    items: [{ fullName: repo.fullName, defaultBranch: repo.defaultBranch }],
  });
  const allowed = await postTask(cookie);
  expect(allowed.status).toBe(201);
  expect(CreateTaskResult.parse(await allowed.json()).replay).toBe(false);
});

it("returns 429 and Retry-After on write bursts for one owner", async () => {
  const first = await login("writer");
  const second = await login("other-writer");
  await grant(first.id);
  await grant(second.id);
  const burst = await Promise.all(Array.from({ length: 3 }, () => postTask(first.cookie)));
  expect(burst.map((response) => response.status).sort()).toEqual([201, 201, 429]);
  const limited = burst.find((response) => response.status === 429);
  if (!limited) throw new Error("burst was not limited");
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(ApiError.parse(await limited.json()).error).toBe("rate_limited");
  const other = await postTask(second.cookie);
  expect(other.status).toBe(201);
});

it("allows cancellation and logout with an exhausted write budget", async () => {
  const { id, cookie } = await login("limited-owner");
  await grant(id);
  const task = await postTask(cookie);
  expect(task.status).toBe(201);
  const { runId } = CreateTaskResult.parse(await task.json());
  expect((await postTask(cookie)).status).toBe(201);
  expect((await postTask(cookie)).status).toBe(429);

  const headers = { cookie };
  const cancel = await fetch(`${url}/v1/runs/${runId}/cancel`, { method: "POST", headers });
  expect(cancel.status).toBe(202);
  expect(CancelResult.parse(await cancel.json())).toEqual({ status: "CANCELLED" });

  const logout = await fetch(`${url}/v1/auth/logout`, { method: "POST", headers });
  expect(logout.status).toBe(204);
  expect(logout.headers.get("set-cookie")).toMatch(/^ca_session=;/);
  expect((await postTask(cookie)).status).toBe(429);
});

it("shares an SSE cap between dashboard and run streams and frees slots on disconnect", async () => {
  const owner = await login("viewer");
  const other = await login("other-viewer");
  await grant(owner.id);
  const task = await postTask(owner.cookie);
  const { runId } = CreateTaskResult.parse(await task.json());
  const controller = new AbortController();
  const otherController = new AbortController();
  const headers = { cookie: owner.cookie };
  try {
    const dashboard = await fetch(`${url}/v1/stream/runs`, { headers, signal: controller.signal });
    expect(dashboard.status).toBe(200);
    const runStream = `${url}/v1/runs/${runId}/stream`;
    const denied = await fetch(runStream, { headers });
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("3");
    expect(ApiError.parse(await denied.json()).error).toBe("rate_limited");

    const otherDashboard = await fetch(`${url}/v1/stream/runs`, {
      headers: { cookie: other.cookie },
      signal: otherController.signal,
    });
    expect(otherDashboard.status).toBe(200);
    controller.abort();
    await expect
      .poll(async () => {
        const attempt = new AbortController();
        try {
          return (await fetch(runStream, { headers, signal: attempt.signal })).status;
        } finally {
          attempt.abort();
        }
      })
      .toBe(200);
  } finally {
    controller.abort();
    otherController.abort();
  }
});

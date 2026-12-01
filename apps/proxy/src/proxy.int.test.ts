import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { getRun, transition } from "@ca/db";
import { seedRun, startTestDb, type TestDb } from "@ca/db/testing";
import { estimateUsage, nextTurn, sseEvents } from "@ca/mock-model";
import { createLogger, signRunToken } from "@ca/server-kit";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MAX_GIT_BODY_BYTES, MODEL_STAGING_PER_REQUEST } from "./body.ts";
import { configFromEnv, type ProxyConfig } from "./config.ts";
import { createProxy } from "./proxy.ts";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const exec = promisify(execFile);
const SECRET = "test-only-run-token-secret-that-is-long-enough";
const REPO = "acme/sample-repo";
const INFO_REFS = `/git/${REPO}.git/info/refs?service=git-upload-pack`;
const UPLOAD_PACK = `/git/${REPO}.git/git-upload-pack`;
const MESSAGES = "/llm/v1/messages";
const COUNT = `${MESSAGES}/count_tokens`;
const modelRequest = {
  model: "claude-opus-5-5",
  max_tokens: 100,
  messages: [{ role: "user" as const, content: "fix it" }],
};
const liveUsage = {
  input_tokens: 100,
  output_tokens: 12,
  cache_read_input_tokens: 40,
  cache_creation_input_tokens: 10,
};
const liveTurn = { content: [{ type: "text" as const, text: "Done" }], stopReason: "end_turn" as const };
const log = createLogger("proxy-test");
const disposers: (() => Promise<void>)[] = [];

let db: TestDb;
let run: Awaited<ReturnType<typeof createRun>>;

async function createRun(status: "RUNNING" | "PROVISIONING" = "RUNNING") {
  const { runId } = await seedRun(db.pool, { repo: REPO });
  expect(
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "test-worker" } }),
  ).toMatchObject({ status: "PROVISIONING" });
  if (status === "RUNNING") {
    expect(await transition(db.pool, { runId, to: "RUNNING", workerId: "test-worker" })).toMatchObject({
      status: "RUNNING",
    });
  }
  const token = await signRunToken(SECRET, runId, new Date(Date.now() + 600_000));
  return { runId, token };
}

beforeAll(async () => {
  db = await startTestDb();
});
beforeEach(async () => {
  run = await createRun();
});
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});
afterAll(async () => {
  await db?.stop();
});

async function startProxy(options: Partial<ProxyConfig> = {}) {
  const config = configFromEnv({ RUN_TOKEN_SECRET: SECRET, MOCK_DELAY_MS: "0" });
  const proxy = createProxy({ pool: db.pool, config: { ...config, ...options }, log });
  const port = await proxy.listen(0);
  disposers.push(() => proxy.close());
  return { proxy, url: `http://127.0.0.1:${port}` };
}

async function startUpstream(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  disposers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("upstream did not bind a TCP port");
  return `http://127.0.0.1:${address.port}`;
}

function client(url: string, apiKey: string, maxRetries = 0) {
  return new Anthropic({ baseURL: `${url}/llm`, apiKey, maxRetries });
}

function messages(url: string, token: string) {
  return fetch(url + MESSAGES, {
    method: "POST",
    headers: { "x-api-key": token },
    body: JSON.stringify(modelRequest),
  });
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

it("mock mode serves the scripted model and meters usage", async () => {
  const { url } = await startProxy();
  const reply = await client(url, run.token).beta.messages.stream(modelRequest).finalMessage();
  expect(reply.stop_reason).toBe("tool_use");
  const usage = estimateUsage(modelRequest, nextTurn(modelRequest));
  expect(usage.input_tokens).toBeGreaterThan(0);
  expect(usage.output_tokens).toBeGreaterThan(0);
  expect(usage.cache_creation_input_tokens).toBeGreaterThan(0);
  expect(usage.cache_read_input_tokens).toBe(0);
  await expect
    .poll(() => getRun(db.pool, run.runId))
    .toMatchObject({
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
    });
});

it("live mode swaps the run token for the real key and meters the stream", async () => {
  const requests: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const anthropicBaseUrl = await startUpstream((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_live_test" });
    for (const chunk of sseEvents(liveTurn, liveUsage, modelRequest.model)) {
      if (chunk.startsWith("event: message_delta\n")) {
        const update = {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: {
            input_tokens: 130,
            output_tokens: 5,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 15,
          },
        };
        res.write(`event: message_delta\ndata: ${JSON.stringify(update)}\n\n`);
      }
      res.write(chunk);
    }
    res.end();
  });
  const { url } = await startProxy({ modelMode: "live", anthropicBaseUrl, anthropicApiKey: "sk-real" });
  const sdk = client(url, run.token);
  const reply = await sdk.beta.messages
    .stream(
      { ...modelRequest, betas: ["prompt-caching-2024-07-31"] },
      {
        query: { beta: true },
        headers: { ...bearer(run.token), cookie: run.token, "anthropic-version": "2026-10-21" },
      },
    )
    .finalMessage();
  expect(reply.stop_reason).toBe("end_turn");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: "/v1/messages?beta=true",
    headers: {
      "x-api-key": "sk-real",
      "anthropic-version": "2026-10-21",
      "anthropic-beta": "prompt-caching-2024-07-31",
    },
  });
  expect(requests[0]?.headers.authorization).toBeUndefined();
  expect(JSON.stringify(requests[0]?.headers)).not.toContain(run.token);
  expect(await getRun(db.pool, run.runId)).toMatchObject({
    inputTokens: 130,
    cacheReadTokens: 50,
    cacheWriteTokens: 15,
    outputTokens: 12,
  });
});

it("refuses a bad token, a finished run and unknown paths", async () => {
  const { url } = await startProxy();
  expect((await messages(url, "bad-token")).status).toBe(401);
  await transition(db.pool, { runId: run.runId, to: "FAILED" });
  expect((await messages(url, run.token)).status).toBe(403);
  expect((await fetch(`${url}/llm/v1/complete`, { method: "POST" })).status).toBe(404);
  expect((await fetch(`${url}/anything`)).status).toBe(404);
  const health = await fetch(`${url}/healthz`);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ ok: true });
});

it("returns HTTP 413 for a 33 MiB model request", async () => {
  const { url } = await startProxy();
  const response = await fetch(url + MESSAGES, {
    method: "POST",
    headers: bearer(run.token),
    body: Buffer.alloc(33 * 1024 * 1024),
  });
  expect(response.status).toBe(413);
  expect(response.headers.get("connection")).toBe("close");
  expect(await response.json()).toMatchObject({ error: { type: "invalid_request_error" } });
});

it("rejects oversized chunked Git uploads before forwarding any bytes", async () => {
  let upstreamRequests = 0;
  const gitUpstream = await startUpstream((req, res) => {
    upstreamRequests += 1;
    req.resume();
    res.end();
  });
  const { url } = await startProxy({ gitUpstream });
  const chunk = Buffer.alloc(64 * 1024);
  let remaining = MAX_GIT_BODY_BYTES + 1;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = Math.min(chunk.length, remaining);
      controller.enqueue(chunk.subarray(0, size));
      remaining -= size;
      if (remaining === 0) controller.close();
    },
  });
  const response = await fetch(url + UPLOAD_PACK, {
    method: "POST",
    headers: { ...bearer(run.token), "content-type": "application/x-git-upload-pack-request" },
    body,
    duplex: "half",
  });
  expect(response.status).toBe(413);
  expect(response.headers.get("connection")).toBe("close");
  expect(await response.json()).toEqual({
    type: "error",
    error: { type: "invalid_request_error", message: "request body too large" },
  });
  expect(upstreamRequests).toBe(0);
});

it("forwards an authorized Git upload within the limit", async () => {
  const received: { path: string | undefined; body: string }[] = [];
  const gitUpstream = await startUpstream(async (req, res) => {
    received.push({ path: req.url, body: (await buffer(req)).toString() });
    res.end("upload-pack result");
  });
  const { url } = await startProxy({ gitUpstream });
  const body = "0014command=ls-refs\n00010000";
  const response = await fetch(url + UPLOAD_PACK, {
    method: "POST",
    headers: { ...bearer(run.token), "content-type": "application/x-git-upload-pack-request" },
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("upload-pack result");
  expect(received).toEqual([{ path: `/${REPO}.git/git-upload-pack`, body }]);
});

it("releases Git staging space even when removing the temporary directory fails", async () => {
  const gitUpstream = await startUpstream(async (req, res) => {
    await buffer(req);
    res.end("upload-pack result");
  });
  const { url } = await startProxy({ gitUpstream, gitStagingBytes: MAX_GIT_BODY_BYTES });
  const upload = () =>
    fetch(url + UPLOAD_PACK, {
      method: "POST",
      headers: { ...bearer(run.token), connection: "close" },
      body: "0014command=ls-refs\n00010000",
    });
  const cleanupError = new Error("forced Git cleanup failure");
  const loggedError = vi.spyOn(log, "error");
  let failedPath: Parameters<typeof rm>[0] | undefined;
  const remove = vi.mocked(rm);
  remove.mockImplementationOnce(async (path) => {
    failedPath = path;
    throw cleanupError;
  });

  try {
    const first = await upload();
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("upload-pack result");
    await expect.poll(() => loggedError.mock.lastCall?.[0]).toEqual({ err: cleanupError });
    const second = await upload();
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("upload-pack result");
  } finally {
    loggedError.mockRestore();
    remove.mockReset();
    if (failedPath !== undefined) await rm(failedPath, { recursive: true, force: true });
  }
});

it.each(["model", "git"])(
  "caps aggregate %s staging and releases capacity when an upload disconnects",
  async (route) => {
    const isGit = route === "git";
    const gitUpstream = await startUpstream((req, res) => {
      req.resume();
      res.end("upload-pack result");
    });
    const { url, proxy } = await startProxy({
      gitUpstream,
      modelStagingBytes: MODEL_STAGING_PER_REQUEST,
      gitStagingBytes: MAX_GIT_BODY_BYTES,
    });
    let incoming: IncomingMessage | undefined;
    proxy.server.prependOnceListener("request", (req) => {
      incoming = req;
    });
    const path = isGit ? UPLOAD_PACK : COUNT;
    const headers = {
      ...bearer(run.token),
      "content-type": isGit ? "application/x-git-upload-pack-request" : "application/json",
    };
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const controller = new AbortController();
    const pending = fetch(url + path, {
      method: "POST",
      headers,
      body: readable,
      duplex: "half",
      signal: controller.signal,
    }).catch(() => undefined);
    const next = () => fetch(url + path, { method: "POST", headers, body: "{}" });
    try {
      await writer.write(Uint8Array.of(123));
      await expect.poll(() => incoming?.readableDidRead).toBe(true);
      const response = await next();
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toMatchObject({ error: { type: "overloaded_error" } });
      controller.abort();
      await expect
        .poll(async () => {
          const retry = await next();
          await retry.text();
          return retry.status;
        })
        .toBe(200);
    } finally {
      controller.abort();
      await writer.abort().catch(() => {});
      await pending;
    }
  },
);

it.each([
  { route: "mock model", reason: "finished" },
  { route: "live model", reason: "finished" },
  { route: "Git", reason: "finished" },
  { route: "live model", reason: "over budget" },
])("refuses a $route upload when the run becomes $reason mid-request", async ({ route, reason }) => {
  const isGit = route === "Git";
  let upstreamRequests = 0;
  const upstream = await startUpstream((req, res) => {
    upstreamRequests += 1;
    req.resume();
    res.end();
  });
  const { url, proxy } = await startProxy({
    modelMode: route === "mock model" ? "mock" : "live",
    anthropicBaseUrl: upstream,
    anthropicApiKey: "sk-real",
    gitUpstream: upstream,
  });
  let incoming: IncomingMessage | undefined;
  proxy.server.prependOnceListener("request", (req) => {
    incoming = req;
  });
  const path = isGit ? UPLOAD_PACK : MESSAGES;
  const headers = {
    ...bearer(run.token),
    "content-type": isGit ? "application/x-git-upload-pack-request" : "application/json",
    ...(isGit ? { "git-protocol": "version=2" } : {}),
  };
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const controller = new AbortController();
  const response = fetch(url + path, {
    method: "POST",
    headers,
    body: readable,
    duplex: "half",
    signal: controller.signal,
  });
  try {
    const body = new TextEncoder().encode(
      isGit ? "0014command=ls-refs\n00010000" : JSON.stringify(modelRequest),
    );
    await writer.write(body.subarray(0, 1));
    // Only the handler consumes the body, after its first authorization check.
    await expect.poll(() => incoming?.readableDidRead).toBe(true);
    expect(upstreamRequests).toBe(0);
    if (reason === "finished") {
      expect(await transition(db.pool, { runId: run.runId, from: ["RUNNING"], to: "FAILED" })).toMatchObject({
        status: "FAILED",
      });
    } else {
      await db.pool.query("UPDATE runs SET token_budget = 50, input_tokens = 60 WHERE id = $1", [run.runId]);
    }
    await writer.write(body.subarray(1));
    await writer.close();

    const refused = await response;
    expect(refused.status).toBe(403);
    expect(upstreamRequests).toBe(0);
    if (isGit) {
      expect(await refused.text()).toBe("run is FAILED");
    } else if (reason === "finished") {
      expect(await refused.json()).toMatchObject({
        error: { type: "permission_error", message: "run is FAILED" },
      });
      expect(await getRun(db.pool, run.runId)).toMatchObject({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
    } else {
      expect(refused.headers.get("x-should-retry")).toBe("false");
      expect(await refused.json()).toMatchObject({ error: { type: "budget_exceeded" } });
      expect(await getRun(db.pool, run.runId)).toMatchObject({
        status: "FAILED",
        errorCode: "budget_exceeded",
      });
    }
  } finally {
    controller.abort();
    await response.catch(() => {});
  }
});

it("enforces the token budget without a retryable status", async () => {
  const { url, proxy } = await startProxy();
  const sdkRun = await createRun();
  await db.pool.query("UPDATE runs SET token_budget = 50, input_tokens = 60 WHERE id IN ($1, $2)", [
    run.runId,
    sdkRun.runId,
  ]);
  const refused = await messages(url, run.token);
  expect(refused.status).toBe(403);
  expect(refused.headers.get("x-should-retry")).toBe("false");
  expect(await refused.json()).toMatchObject({ type: "error", error: { type: "budget_exceeded" } });
  expect(await getRun(db.pool, run.runId)).toMatchObject({ status: "FAILED", errorCode: "budget_exceeded" });

  let requests = 0;
  proxy.server.on("request", () => {
    requests += 1;
  });
  await expect(client(url, sdkRun.token, 2).beta.messages.create(modelRequest)).rejects.toBeInstanceOf(
    Anthropic.PermissionDeniedError,
  );
  expect(requests).toBe(1);
  expect(await getRun(db.pool, sdkRun.runId)).toMatchObject({
    status: "FAILED",
    errorCode: "budget_exceeded",
  });
});

it("git: fetch of the run's own repo is forwarded with the proxy's credentials", async () => {
  const requests: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  const gitUpstream = await startUpstream((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.writeHead(200, {
      "content-type": "application/x-git-upload-pack-advertisement",
      "cache-control": "no-cache",
    });
    res.end("advertised refs");
  });
  const { url } = await startProxy({ gitUpstream, gitUpstreamToken: "up-token" });
  const provisioning = await createRun("PROVISIONING");
  const basic = `Basic ${Buffer.from(`x:${provisioning.token}`).toString("base64")}`;
  for (const auth of [bearer(run.token).authorization, basic]) {
    const response = await fetch(url + INFO_REFS, {
      headers: { authorization: auth, "git-protocol": "version=2", cookie: run.token },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(await response.text()).toBe("advertised refs");
  }
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.url).toBe(`/${REPO}.git/info/refs?service=git-upload-pack`);
    expect(request.headers.authorization).toBe(
      `Basic ${Buffer.from("x-access-token:up-token").toString("base64")}`,
    );
    expect(request.headers["git-protocol"]).toBe("version=2");
    expect(JSON.stringify(request.headers)).not.toContain(run.token);
    expect(JSON.stringify(request.headers)).not.toContain(provisioning.token);
  }
});

it("git: push, other repositories and bad tokens are refused", async () => {
  const { url } = await startProxy();
  const headers = bearer(run.token);
  const push = await fetch(url + INFO_REFS.replace("git-upload-pack", "git-receive-pack"), { headers });
  expect(push.status).toBe(403);
  expect(await push.text()).toBe("push is not allowed");
  expect((await fetch(`${url}/git/${REPO}.git/git-receive-pack`, { method: "POST", headers })).status).toBe(
    403,
  );
  expect((await fetch(url + INFO_REFS.replace("sample-repo", "other-repo"), { headers })).status).toBe(403);
  const noToken = await fetch(url + INFO_REFS);
  expect(noToken.status).toBe(401);
  expect(noToken.headers.get("www-authenticate")).toBe('Basic realm="cloud-agents"');
});

it("git: an over-budget run is refused before anything is forwarded", async () => {
  let upstreamRequests = 0;
  const gitUpstream = await startUpstream((_req, res) => {
    upstreamRequests += 1;
    res.end();
  });
  const { url } = await startProxy({ gitUpstream });
  await db.pool.query("UPDATE runs SET token_budget = 50, input_tokens = 60 WHERE id = $1", [run.runId]);
  const refused = await fetch(url + INFO_REFS, { headers: bearer(run.token) });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toBe("token budget exhausted");
  expect(upstreamRequests).toBe(0);
});

it("counts tokens without metering the request in mock or live mode", async () => {
  const mock = await startProxy();
  const body = JSON.stringify(modelRequest);
  const init = { method: "POST", headers: bearer(run.token), body };
  const mocked = await fetch(mock.url + COUNT, init);
  expect(mocked.status).toBe(200);
  expect(await mocked.json()).toEqual({ input_tokens: Math.ceil(Buffer.byteLength(body) / 4) });

  const paths: (string | undefined)[] = [];
  const anthropicBaseUrl = await startUpstream((req, res) => {
    paths.push(req.url);
    req.resume();
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_json_test" });
    res.end(JSON.stringify({ input_tokens: 17, usage: liveUsage }));
  });
  const live = await startProxy({ modelMode: "live", anthropicBaseUrl, anthropicApiKey: "sk-real" });
  const counted = await fetch(`${live.url}${COUNT}?beta=true`, init);
  expect(counted.status).toBe(200);
  expect(await counted.json()).toMatchObject({ input_tokens: 17 });
  expect(await getRun(db.pool, run.runId)).toMatchObject({ inputTokens: 0, outputTokens: 0 });

  const message = await messages(live.url, run.token);
  expect(message.status).toBe(200);
  expect(message.headers.get("request-id")).toBe("req_json_test");
  expect(await message.json()).toMatchObject({ usage: liveUsage });
  expect(await getRun(db.pool, run.runId)).toMatchObject({
    inputTokens: 100,
    outputTokens: 12,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
  });
  expect(paths).toEqual(["/v1/messages/count_tokens?beta=true", "/v1/messages"]);
});

it("accumulates usage across model calls for the same run", async () => {
  const anthropicBaseUrl = await startUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ usage: liveUsage }));
  });
  const { url } = await startProxy({ modelMode: "live", anthropicBaseUrl, anthropicApiKey: "sk-real" });
  for (let call = 1; call <= 3; call += 1) {
    const reply = await messages(url, run.token);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ usage: liveUsage });
    expect(await getRun(db.pool, run.runId)).toMatchObject({
      inputTokens: call * liveUsage.input_tokens,
      outputTokens: call * liveUsage.output_tokens,
      cacheReadTokens: call * liveUsage.cache_read_input_tokens,
      cacheWriteTokens: call * liveUsage.cache_creation_input_tokens,
    });
  }
});

it("aborts a disconnected live stream and records the usage already received", async () => {
  let upstreamClosed = false;
  const anthropicBaseUrl = await startUpstream((req, res) => {
    req.resume();
    res.once("close", () => {
      upstreamClosed = true;
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const [start] = sseEvents(liveTurn, liveUsage, modelRequest.model);
    if (start === undefined) throw new Error("missing message_start");
    res.write(start);
  });
  const { url } = await startProxy({ modelMode: "live", anthropicBaseUrl, anthropicApiKey: "sk-real" });
  const reply = await messages(url, run.token);
  const reader = reply.body?.getReader();
  if (!reader) throw new Error("expected a streaming reply");
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("stream ended before message_start");
    seen += decoder.decode(chunk.value, { stream: true });
  }
  expect(seen).toContain("message_start");
  await reader.cancel();
  await expect.poll(() => upstreamClosed).toBe(true);
  await expect
    .poll(() => getRun(db.pool, run.runId))
    .toMatchObject({
      inputTokens: 100,
      outputTokens: 1,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
    });
});

it("waits for an interrupted live stream's usage write before close resolves", async () => {
  const anthropicBaseUrl = await startUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const [start] = sseEvents(liveTurn, liveUsage, modelRequest.model);
    if (start === undefined) throw new Error("missing message_start");
    res.write(start);
  });
  const { proxy, url } = await startProxy({
    modelMode: "live",
    anthropicBaseUrl,
    anthropicApiKey: "sk-real",
  });
  // The response headers are sent with the first event, after the proxy has metered it.
  const reply = await messages(url, run.token);
  expect(reply.status).toBe(200);

  const lock = await db.pool.connect();
  let closing: Promise<void>;
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [run.runId]);
    const {
      rows: [blocker],
    } = await lock.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    if (!blocker) throw new Error("missing row-lock holder");
    let closed = false;
    closing = proxy.close().then(() => {
      closed = true;
    });
    await expect
      .poll(async () => {
        const { rows } = await db.pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT FROM pg_stat_activity
              WHERE $1 = ANY(pg_blocking_pids(pid))
                AND query LIKE 'UPDATE runs SET input_tokens%'
           ) AS waiting`,
          [blocker.pid],
        );
        return rows[0]?.waiting;
      })
      .toBe(true);
    expect(closed).toBe(false);
  } finally {
    try {
      await lock.query("ROLLBACK");
    } finally {
      lock.release();
    }
  }
  await closing;
  expect(await getRun(db.pool, run.runId)).toMatchObject({
    inputTokens: 100,
    outputTokens: 1,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
  });
});

it.skipIf(process.platform === "win32")("a real git clone works through the proxy", async () => {
  const root = await mkdtemp(join(tmpdir(), "ca-proxy-git-"));
  disposers.push(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "work");
  await cp(resolve(import.meta.dirname, "../../../fixtures/sample-repo"), work, { recursive: true });
  const git = (...args: string[]) =>
    exec(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args],
      {
        cwd: work,
      },
    );
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  await mkdir(join(root, "acme"));
  await git("clone", "-q", "--bare", work, join(root, `${REPO}.git`));

  const gitUpstream = await startUpstream(async (req, res) => {
    const [path, query] = (req.url ?? "").split("?", 2);
    const protocol = req.headers["git-protocol"];
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path,
        QUERY_STRING: query ?? "",
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_GIT_PROTOCOL: Array.isArray(protocol) ? protocol.join(", ") : protocol,
      },
    });
    req.pipe(backend.stdin);
    try {
      const [output, error, [code]] = await Promise.all([
        buffer(backend.stdout),
        buffer(backend.stderr),
        once(backend, "close"),
      ]);
      const boundary = output.indexOf("\r\n\r\n");
      if (code !== 0 || boundary < 0) throw new Error(`git http-backend failed: ${error.toString()}`);
      for (const line of output.subarray(0, boundary).toString().split("\r\n")) {
        const index = line.indexOf(":");
        const name = line.slice(0, index);
        const value = line.slice(index + 1).trim();
        if (name === "Status") res.statusCode = Number.parseInt(value, 10);
        else res.setHeader(name, value);
      }
      res.end(output.subarray(boundary + 4));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });
  const { url } = await startProxy({ gitUpstream });
  const clone = join(root, "clone");
  await git(
    "-c",
    `http.extraHeader=Authorization: Bearer ${run.token}`,
    "clone",
    `${url}/git/${REPO}.git`,
    clone,
  );
  expect(await readFile(join(clone, "src/math.js"), "utf8")).toBe(
    await readFile(join(work, "src/math.js"), "utf8"),
  );
});

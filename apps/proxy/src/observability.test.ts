import { Writable } from "node:stream";
import type { Pool } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  initTelemetry,
  signRunToken,
  type TelemetryHandle,
} from "@ca/server-kit";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@ca/server-kit/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { RunContext } from "./auth.ts";
import { configFromEnv } from "./config.ts";
import { createProxy } from "./proxy.ts";

const SECRET = "test-only-run-token-secret-that-is-long-enough";
const TRACE_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const TRACE_PARENT = `00-${TRACE_ID}-0123456789abcdef-01`;
const MODEL = "claude-opus-5-5";

function testLogger() {
  return createLogger(
    "proxy-test",
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  );
}

function testRun(overrides: Partial<RunContext> = {}): RunContext {
  return {
    runId: "00000000-0000-7000-8000-000000000001",
    status: "RUNNING",
    repo: "acme/widgets",
    tokenBudget: 1_000_000,
    usedTokens: 0,
    traceParent: TRACE_PARENT,
    model: MODEL,
    ...overrides,
  };
}

function mockPool(run: RunContext, opts: { ready?: boolean } = {}) {
  const query = vi.fn(async (sql: string) => {
    if (sql === "SELECT 1") {
      if (opts.ready === false) throw new Error("postgres is down");
      return { rows: [{ ready: 1 }] };
    }
    if (sql.includes("FROM runs r JOIN tasks")) return { rows: [run] };
    if (sql.includes("UPDATE runs SET input_tokens")) return { rows: [] };
    throw new Error(`unexpected pool query: ${sql}`);
  });
  const client = {
    query: vi.fn(async (_sql: string): Promise<{ rows: unknown[] }> => ({ rows: [] })),
    on: vi.fn(),
    off: vi.fn(),
    release: vi.fn(),
  };
  const pool = { query, connect: vi.fn(async () => client) } as unknown as Pool;
  return { pool, query, client };
}

const disposers: (() => Promise<void>)[] = [];
let exporter: InMemorySpanExporter;
let telemetry: TelemetryHandle;

beforeAll(() => {
  exporter = new InMemorySpanExporter();
  telemetry = initTelemetry({ service: "proxy-test", spanProcessor: new SimpleSpanProcessor(exporter) });
});
beforeEach(() => exporter.reset());
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});
afterAll(async () => {
  await telemetry.shutdown();
});

async function startProxy(run: RunContext, opts: { ready?: boolean } = {}) {
  const metrics = createMetricsRegistry("proxy-test");
  const config = configFromEnv({ RUN_TOKEN_SECRET: SECRET, MOCK_DELAY_MS: "0" });
  const db = mockPool(run, opts);
  const proxy = createProxy({ pool: db.pool, config, log: testLogger(), metrics });
  const port = await proxy.listen(0);
  disposers.push(() => proxy.close());
  return { proxy, metrics, db, url: `http://127.0.0.1:${port}` };
}

function metricValue(text: string, name: string, labels: Record<string, string> = {}): number | null {
  const line = text
    .split("\n")
    .find(
      (candidate) =>
        candidate.startsWith(`${name}{`) &&
        Object.entries(labels).every(([key, value]) => candidate.includes(`${key}="${value}"`)),
    );
  return line ? Number(line.slice(line.lastIndexOf(" ") + 1)) : null;
}

async function tokenFor(runId: string): Promise<string> {
  return signRunToken(SECRET, runId, new Date(Date.now() + 600_000));
}

it("serves /metrics and /readyz", async () => {
  const ready = await startProxy(testRun());
  const metricsResponse = await fetch(`${ready.url}/metrics`);
  expect(metricsResponse.status).toBe(200);
  expect(metricsResponse.headers.get("content-type")).toContain("text/plain");

  const readyResponse = await fetch(`${ready.url}/readyz`);
  expect(readyResponse.status).toBe(200);
  expect(await readyResponse.json()).toEqual({ ok: true, checks: { postgres: true } });

  const unready = await startProxy(testRun({ runId: "00000000-0000-7000-8000-000000000002" }), {
    ready: false,
  });
  const unreadyResponse = await fetch(`${unready.url}/readyz`);
  expect(unreadyResponse.status).toBe(503);
  expect(await unreadyResponse.json()).toEqual({ ok: false, checks: { postgres: false } });
});

it("meters a mock model request and continues the run trace", async () => {
  const run = testRun();
  const { url } = await startProxy(run);
  const token = await tokenFor(run.runId);
  const response = await fetch(`${url}/llm/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": token },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 100,
      messages: [{ role: "user", content: "fix it" }],
    }),
  });
  expect(response.status).toBe(200);
  await response.text();

  await expect
    .poll(async () =>
      metricValue(await (await fetch(`${url}/metrics`)).text(), "ca_proxy_llm_requests_total"),
    )
    .toBe(1);
  const text = await (await fetch(`${url}/metrics`)).text();
  const modelLabels = { model: MODEL, mode: "mock" };
  expect(metricValue(text, "ca_proxy_llm_requests_total", { ...modelLabels, status_class: "2xx" })).toBe(1);
  expect(metricValue(text, "ca_proxy_llm_duration_seconds_count", modelLabels)).toBe(1);
  expect(metricValue(text, "ca_proxy_llm_ttft_seconds_count", modelLabels)).toBe(1);
  expect(metricValue(text, "ca_proxy_tokens_total", { model: MODEL, kind: "input" })).toBeGreaterThan(0);
  expect(metricValue(text, "ca_proxy_tokens_total", { model: MODEL, kind: "output" })).toBeGreaterThan(0);
  expect(metricValue(text, "ca_proxy_tokens_total", { model: MODEL, kind: "cache_write" })).toBeGreaterThan(
    0,
  );
  expect(metricValue(text, "ca_proxy_cost_usd_total", { model: MODEL })).toBeGreaterThan(0);

  const span = exporter.getFinishedSpans().find((finished) => finished.name === "proxy.llm");
  expect(span).toBeDefined();
  expect(span?.spanContext().traceId).toBe(TRACE_ID);
  expect(span?.parentSpanContext?.isRemote).toBe(true);
  expect(span?.attributes["ca.run_id"]).toBe(run.runId);
  expect(span?.attributes["ca.model"]).toBe(MODEL);
  expect(typeof span?.attributes["ca.ttft_ms"]).toBe("number");
  expect(span?.attributes["ca.tokens.input"]).toBeGreaterThan(0);
});

it("counts budget-exceeded model rejections and terminal run outcome", async () => {
  const run = testRun({ usedTokens: 1_000_000 });
  const { url, metrics, db } = await startProxy(run);
  db.client.query.mockImplementation(async (sql: string) => {
    if (sql.includes("UPDATE runs r SET"))
      return { rows: [{ ...run, status: "FAILED", errorCode: "budget_exceeded" }] };
    return { rows: [] };
  });
  const token = await tokenFor(run.runId);
  const response = await fetch(`${url}/llm/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": token },
    body: JSON.stringify({ model: MODEL, max_tokens: 100, messages: [{ role: "user", content: "fix it" }] }),
  });
  expect(response.status).toBe(403);
  const text = await metrics.metrics();
  expect(metricValue(text, "ca_proxy_budget_exceeded_total")).toBe(1);
  expect(
    metricValue(text, "ca_runs_terminal_total", { status: "FAILED", error_code: "budget_exceeded" }),
  ).toBe(1);
});

it("ignores untrusted sandbox body model names and skips TTFT for count_tokens", async () => {
  const run = testRun({ model: "custom-unlisted-model" });
  const { url, metrics } = await startProxy(run);
  const token = await tokenFor(run.runId);
  const response = await fetch(`${url}/llm/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "x-api-key": token },
    body: JSON.stringify({
      model: "attacker-controlled-cardinality-bomb",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  expect(response.status).toBe(200);
  const text = await metrics.metrics();
  expect(text).not.toContain("attacker-controlled-cardinality-bomb");
  expect(text).not.toContain("custom-unlisted-model");
  expect(
    metricValue(text, "ca_proxy_llm_requests_total", { model: "other", status_class: "2xx", mode: "mock" }),
  ).toBe(1);
  expect(metricValue(text, "ca_proxy_llm_ttft_seconds_count", { model: "other", mode: "mock" })).toBeNull();
});

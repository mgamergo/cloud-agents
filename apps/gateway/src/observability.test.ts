import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { objectKeys, type RunSpec, type RunStatus } from "@ca/contracts";
import { failRun, getRun, loadRunWithSpec, type Pool, type RunRow, transition } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  initTelemetry,
  MemoryBlobStore,
  type Redis,
  signRunToken,
} from "@ca/server-kit";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@ca/server-kit/testing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { handleArtifact } from "./artifacts.ts";
import { SandboxConnection } from "./connection.ts";
import { createGatewayMetrics } from "./metrics.ts";
import { ProgressTracker } from "./progress.ts";

vi.mock("@ca/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ca/db")>();
  return {
    ...actual,
    failRun: vi.fn(),
    getRun: vi.fn(),
    loadRunWithSpec: vi.fn(),
    transition: vi.fn(),
  };
});

const SECRET = "s".repeat(32);
const RUN_ID = "01932c9f-8c18-7ac1-9f70-a7f0ec98b401";
const TRACE_PARENT = "00-1234567890abcdef1234567890abcdef-1234567890abcdef-01";
const TRACE_ID = "1234567890abcdef1234567890abcdef";

let exporter: InMemorySpanExporter;

beforeAll(() => {
  exporter = new InMemorySpanExporter();
  initTelemetry({ service: "gateway-observability-test", spanProcessor: new SimpleSpanProcessor(exporter) });
});

beforeEach(() => {
  exporter.reset();
  vi.mocked(getRun).mockReset();
  vi.mocked(loadRunWithSpec).mockReset();
  vi.mocked(transition).mockReset();
  vi.mocked(failRun).mockReset();
});

function testLogger() {
  const log = createLogger("gateway-observability-test");
  log.level = "silent";
  return log;
}

function runRow(status: RunStatus = "RUNNING"): RunRow {
  const now = new Date();
  return {
    id: RUN_ID,
    taskId: "01932c9f-8c18-7ac1-9f70-a7f0ec98b402",
    attempt: 1,
    status,
    model: null,
    availableAt: now,
    workerId: "worker",
    leaseExpiresAt: null,
    sandboxId: null,
    baseSha: null,
    deadlineAt: null,
    maxTurns: 10,
    tokenBudget: 1000,
    traceParent: TRACE_PARENT,
    lastEventSeq: 0,
    lastEventAt: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    summary: null,
    changedFiles: null,
    diffObjectKey: null,
    transcriptObjectKey: null,
    resultBranch: null,
    prUrl: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    startedAt: now,
    finalizingStartedAt: null,
    finishedAt: null,
    updatedAt: now,
  };
}

function spec(): RunSpec {
  return {
    runId: RUN_ID,
    taskId: "01932c9f-8c18-7ac1-9f70-a7f0ec98b402",
    attempt: 1,
    repo: "acme/widgets",
    baseBranch: "main",
    prompt: "fix it",
    maxTurns: 10,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function metricLine(text: string, name: string, label?: string): string | undefined {
  return text
    .split("\n")
    .find((line) => line.startsWith(`${name}{`) && (label === undefined || line.includes(label)));
}

class ResponseDouble {
  statusCode = 200;
  body = "";
  readonly headers = new Map<string, string>();

  setHeader(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }

  once(): this {
    return this;
  }

  end(chunk?: unknown): this {
    if (chunk !== undefined) this.body = String(chunk);
    return this;
  }
}

function artifactRequest(token: string, body: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "PUT";
  req.url = `/v1/runs/${RUN_ID}/artifacts/diff`;
  req.headers.authorization = `Bearer ${token}`;
  req.push(body);
  req.push(null);
  return req;
}

class SocketDouble extends EventEmitter {
  readonly readyState = WebSocket.OPEN;
  private readonly sent: string[] = [];

  send(data: unknown): void {
    this.sent.push(String(data));
  }

  close(): void {}

  messages(): unknown[] {
    return this.sent.map((data) => JSON.parse(data));
  }

  async waitFor(type: string): Promise<void> {
    const end = performance.now() + 2_000;
    while (
      !this.messages().some(
        (msg) => typeof msg === "object" && msg !== null && "type" in msg && msg.type === type,
      )
    ) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${type}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

function connectionHarness() {
  const registry = createMetricsRegistry("gateway-connection-test");
  const metrics = createGatewayMetrics(registry);
  const query = vi.fn(async () => ({ rows: [] }));
  const pool = { query } as unknown as Pool;
  const redis = {
    xrevrange: vi.fn(async () => []),
    xadd: vi.fn(async () => "1-0"),
  } as unknown as Redis;
  const log = testLogger();
  const progress = new ProgressTracker(pool, log, 60_000);
  const blobs = new MemoryBlobStore();
  const socket = new SocketDouble();
  const connection = new SandboxConnection(socket as unknown as WebSocket, RUN_ID, {
    pool,
    redis,
    blobs,
    log,
    progress,
    metrics,
  });
  return { registry, socket, connection, blobs };
}

async function sayHello(harness: ReturnType<typeof connectionHarness>): Promise<void> {
  harness.socket.emit(
    "message",
    Buffer.from(JSON.stringify({ type: "hello", runId: RUN_ID, adapterVersion: "test" })),
  );
  await harness.socket.waitFor("welcome");
}

describe("gateway observability", () => {
  it("exports gateway gauges and artifact upload metrics while tracing the upload", async () => {
    const registry = createMetricsRegistry("gateway-test");
    const metrics = createGatewayMetrics(registry, () => ({ activeConnections: 3, progressDirtyRuns: 2 }));
    const blobs = new MemoryBlobStore();
    const row = runRow();
    vi.mocked(getRun).mockResolvedValue(row);
    const token = await signRunToken(SECRET, RUN_ID, new Date(Date.now() + 60_000));
    const res = new ResponseDouble();

    const handled = await handleArtifact(
      artifactRequest(token, "patch bytes"),
      res as unknown as ServerResponse,
      {
        pool: {} as unknown as Pool,
        blobs,
        tokenSecret: SECRET,
        log: testLogger(),
        metrics,
      },
    );

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(blobs.objects.get(objectKeys.diff(RUN_ID))).toBe("patch bytes");
    const span = exporter.getFinishedSpans().find((finished) => finished.name === "gateway.artifact_upload");
    expect(span?.spanContext().traceId).toBe(TRACE_ID);
    expect(span?.parentSpanContext?.isRemote).toBe(true);
    expect(span?.attributes).toMatchObject({
      "ca.run_id": RUN_ID,
      "ca.artifact_kind": "diff",
      "ca.bytes": 11,
    });

    const text = await registry.metrics();
    expect(metricLine(text, "ca_gateway_connections_active")?.endsWith(" 3")).toBe(true);
    expect(metricLine(text, "ca_gateway_progress_dirty_runs")?.endsWith(" 2")).toBe(true);
    expect(
      metricLine(text, "ca_gateway_artifacts_uploaded_total", 'kind="diff"')?.includes('status="2xx"'),
    ).toBe(true);
    expect(metricLine(text, "ca_gateway_artifact_bytes_total", 'kind="diff"')?.endsWith(" 11")).toBe(true);
  });

  it("traces sandbox hello, done, and fail and records Redis event metrics", async () => {
    const row = runRow();
    vi.mocked(transition).mockResolvedValue(row);
    vi.mocked(loadRunWithSpec).mockResolvedValue({
      run: row,
      spec: spec(),
      installationId: "1",
      ownerId: "owner",
    });
    vi.mocked(getRun).mockResolvedValue(row);
    vi.mocked(failRun).mockResolvedValue({ run: row, retryRunId: null });

    const first = connectionHarness();
    await sayHello(first);
    first.socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "event",
          event: {
            runId: RUN_ID,
            seq: 1,
            ts: new Date().toISOString(),
            type: "log",
            ephemeral: false,
            payload: { level: "info", message: "hello" },
          },
        }),
      ),
    );
    await first.socket.waitFor("ack");
    await first.blobs.put(objectKeys.transcript(RUN_ID), "");
    first.socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "done",
          summary: "done",
          changedFiles: ["a.ts"],
          baseSha: "abc",
          diffKey: null,
          transcriptKey: objectKeys.transcript(RUN_ID),
          lastSeq: 1,
        }),
      ),
    );
    await first.socket.waitFor("done.ack");

    const second = connectionHarness();
    await sayHello(second);
    second.socket.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "fail", code: "refused", message: "no", lastSeq: 0 })),
    );
    await second.socket.waitFor("done.ack");

    const spans = exporter.getFinishedSpans();
    for (const name of ["gateway.hello", "gateway.done", "gateway.fail"]) {
      const span = spans.find((finished) => finished.name === name);
      expect(span?.spanContext().traceId, name).toBe(TRACE_ID);
      expect(span?.attributes["ca.run_id"]).toBe(RUN_ID);
    }
    const text = await first.registry.metrics();
    expect(metricLine(text, "ca_gateway_events_ingested_total", 'type="log"')?.endsWith(" 1")).toBe(true);
    expect(metricLine(text, "ca_gateway_redis_append_duration_seconds_count")?.endsWith(" 1")).toBe(true);
  });
});

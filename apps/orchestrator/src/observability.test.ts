import { objectKeys } from "@ca/contracts";
import type { Pool, RunRow } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  initTelemetry,
  MemoryBlobStore,
  type TelemetryHandle,
} from "@ca/server-kit";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@ca/server-kit/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { githubError } from "./finalize-errors.ts";
import { Finalizer } from "./finalizer.ts";
import { Github } from "./github.ts";
import { createOrchestratorMetrics } from "./metrics.ts";

describe("createOrchestratorMetrics", () => {
  it("produces the expected metric families and snapshot gauges", async () => {
    const registry = createMetricsRegistry("test");
    const metrics = createOrchestratorMetrics(registry, () => ({
      ownedByStatus: { RUNNING: 2, FINALIZING: 1 },
      sandboxSlotsUsed: 2,
      activeFinalizers: 1,
      fenceOpen: true,
    }));
    metrics.claimed();
    metrics.adopted();
    metrics.terminal("FAILED", "provision_failed");
    metrics.terminal("CANCELLED", null);
    metrics.observePhase("queue_wait", 1.5);
    metrics.observePhase("provision", 2);
    metrics.observePhase("finalize", 3);
    metrics.heartbeatError();
    metrics.watchdogAction("stalled");
    metrics.reaped();
    metrics.finalizeRetry();

    const text = await registry.metrics();
    expect(text).toContain("# HELP ca_runs_claimed_total Runs claimed from the queue");
    expect(text).toMatch(/ca_runs_claimed_total\{[^}]*\} 1/);
    expect(text).toMatch(/ca_runs_adopted_total\{[^}]*\} 1/);
    expect(text).toMatch(
      /ca_runs_terminal_total\{[^}]*status="FAILED"[^}]*error_code="provision_failed"[^}]*\} 1/,
    );
    expect(text).toMatch(/ca_runs_terminal_total\{[^}]*status="CANCELLED"[^}]*error_code="none"[^}]*\} 1/);
    expect(text).toMatch(/ca_run_phase_duration_seconds_count\{[^}]*phase="queue_wait"[^}]*\} 1/);
    expect(text).toMatch(/ca_run_phase_duration_seconds_count\{[^}]*phase="provision"[^}]*\} 1/);
    expect(text).toMatch(/ca_run_phase_duration_seconds_count\{[^}]*phase="finalize"[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_owned_runs\{[^}]*status="RUNNING"[^}]*\} 2/);
    expect(text).toMatch(/ca_orchestrator_owned_runs\{[^}]*status="FINALIZING"[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_sandbox_slots_used\{[^}]*\} 2/);
    expect(text).toMatch(/ca_orchestrator_active_finalizers\{[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_fence_open\{[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_heartbeat_errors_total\{[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_watchdog_actions_total\{[^}]*reason="stalled"[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_reaped_sandboxes_total\{[^}]*\} 1/);
    expect(text).toMatch(/ca_orchestrator_finalize_retries_total\{[^}]*\} 1/);
  });

  it("updates snapshot gauges on every scrape", async () => {
    const registry = createMetricsRegistry("test");
    let running = 1;
    createOrchestratorMetrics(registry, () => ({
      ownedByStatus: { RUNNING: running },
      sandboxSlotsUsed: running,
      activeFinalizers: 0,
      fenceOpen: false,
    }));
    expect((await registry.metrics()).replace(/\n/g, " ")).toMatch(/ca_orchestrator_fence_open\{[^}]*\} 0/);
    running = 3;
    const text = await registry.metrics();
    expect(text).toMatch(/ca_orchestrator_owned_runs\{[^}]*status="RUNNING"[^}]*\} 3/);
    expect(text).toMatch(/ca_orchestrator_sandbox_slots_used\{[^}]*\} 3/);
  });
});

describe("Finalizer tracing", () => {
  const runId = "1092327b-66e5-45ce-81b2-c7ad7e6004a0";
  const taskId = "2092327b-66e5-45ce-81b2-c7ad7e6004a0";
  const workerId = "worker-test";
  const traceId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const traceParent = `00-${traceId}-0123456789abcdef-01`;
  let exporter: InMemorySpanExporter;
  let telemetry: TelemetryHandle | undefined;

  beforeAll(() => {
    exporter = new InMemorySpanExporter();
    telemetry = initTelemetry({
      service: "orchestrator-test",
      spanProcessor: new SimpleSpanProcessor(exporter),
    });
  });

  afterAll(async () => {
    await telemetry?.shutdown();
  });

  function runRow(): RunRow & {
    repo: string;
    baseBranch: string;
    prompt: string;
    installationId: string;
    ownerId: string;
  } {
    const now = new Date();
    return {
      id: runId,
      taskId,
      attempt: 1,
      status: "FINALIZING",
      model: "claude-opus-5-5",
      availableAt: now,
      workerId,
      leaseExpiresAt: null,
      sandboxId: "sandbox-1",
      baseSha: "a".repeat(40),
      deadlineAt: null,
      maxTurns: 50,
      tokenBudget: 0,
      traceParent,
      lastEventSeq: 0,
      lastEventAt: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      summary: "did the thing",
      changedFiles: null,
      diffObjectKey: objectKeys.diff(runId),
      transcriptObjectKey: objectKeys.transcript(runId),
      resultBranch: null,
      prUrl: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      startedAt: now,
      finalizingStartedAt: now,
      finishedAt: null,
      updatedAt: now,
      repo: "acme/widgets",
      baseBranch: "main",
      prompt: "fix the bug",
      installationId: "12345",
      ownerId: "dev:tester",
    };
  }

  /** Answers the queries loadRunWithSpec, stillLeased, and reconcileTranscript make, in order of specificity. */
  function stubPool(row: ReturnType<typeof runRow>): Pool {
    const query = async (text: string) => {
      if (typeof text === "string" && text.includes("FROM runs r JOIN tasks t"))
        return { rows: [row], rowCount: 1 };
      if (typeof text === "string" && text.includes("SELECT EXISTS"))
        return { rows: [{ ok: true }], rowCount: 1 };
      if (typeof text === "string" && text.includes("INSERT INTO run_events"))
        return { rows: [], rowCount: 0 };
      throw new Error(`unexpected query: ${String(text).slice(0, 120)}`);
    };
    return { query } as unknown as Pool;
  }

  it("emits finalize, artifacts, and publish spans sharing the run's trace", async () => {
    const patch = [
      "diff --git a/file.txt b/file.txt",
      "index 0000000..1111111 100644",
      "--- a/file.txt",
      "+++ b/file.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    const blobs = new MemoryBlobStore();
    blobs.objects.set(objectKeys.transcript(runId), "");
    blobs.objects.set(objectKeys.diff(runId), patch);
    const github = new Github({
      apiUrl: "http://github.invalid",
      gitUrl: "http://github.invalid",
      credential: () => "cred",
    });
    github.token = async () => {
      throw githubError(503);
    };
    const finalizer = new Finalizer({
      pool: stubPool(runRow()),
      blobs,
      github,
      log: createLogger("test"),
      webUrl: "http://web.invalid",
      enableDevLogin: true,
    });

    const outcome = await finalizer.attempt(runId, workerId, () => true);
    expect(outcome).toBe("retry");

    const spans = exporter.getFinishedSpans();
    const finalize = spans.find((span) => span.name === "orchestrator.finalize");
    const artifacts = spans.find((span) => span.name === "finalizer.artifacts");
    const publish = spans.find((span) => span.name === "finalizer.publish");
    expect(finalize).toBeDefined();
    expect(artifacts).toBeDefined();
    expect(publish).toBeDefined();
    for (const span of [finalize, artifacts, publish]) {
      expect(span?.spanContext().traceId).toBe(traceId);
    }
    expect(finalize?.attributes["ca.run_id"]).toBe(runId);
    expect(finalize?.attributes["ca.repo"]).toBe("acme/widgets");
    expect(artifacts?.parentSpanContext?.spanId).toBe(finalize?.spanContext().spanId);
    expect(publish?.parentSpanContext?.spanId).toBe(finalize?.spanContext().spanId);
  });
});

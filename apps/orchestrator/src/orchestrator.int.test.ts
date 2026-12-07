import { setTimeout as delay } from "node:timers/promises";
import * as dbOperations from "@ca/db";
import { failRun, getRun, releaseLeases, transition } from "@ca/db";
import type { TestDb } from "@ca/db/testing";
import { seedRun, startTestDb } from "@ca/db/testing";
import { DockerProvider, FakeProvider } from "@ca/sandbox-provider";
import { createLogger, verifyRunToken } from "@ca/server-kit";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OrchestratorConfig } from "./config.ts";
import { Orchestrator } from "./orchestrator.ts";
import { reapSandboxes } from "./recovery.ts";

let db: TestDb;

beforeAll(async () => {
  db = await startTestDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.pool.query("TRUNCATE tasks, runs, run_events");
});

function setup(provider = new FakeProvider(), overrides: Partial<OrchestratorConfig> = {}) {
  const config: OrchestratorConfig = {
    workerId: `w-${crypto.randomUUID().slice(0, 8)}`,
    deploymentId: "test",
    runTokenSecret: "s".repeat(32),
    sandbox: { image: "img", network: "none", cpu: 1, memoryMb: 256, pidsLimit: 64, runtime: "runc" },
    sandboxEnv: {
      gatewayUrl: "ws://gw",
      llmBaseUrl: "http://llm",
      gitBaseUrl: "http://git",
      agentModel: "claude-opus-5-5",
    },
    maxConcurrent: 10,
    perOwnerLimit: 100,
    leaseSeconds: 30,
    deadlineMinutes: 60,
    deferSeconds: 10,
    claimPollMs: 100,
    heartbeatMs: 200,
    watchdogMs: 200,
    stallMinutes: 10,
    provisionMinutes: 2,
    selfFenceMs: 20000,
    reapMs: 30_000,
    orphanGraceMs: 120_000,
    finalizingMinutes: 5,
    maxFinalizers: 2,
    adminPort: 9091,
    ...overrides,
  };
  const log = createLogger("test");
  log.level = "silent";
  return {
    orch: new Orchestrator({ pool: db.pool, databaseUrl: db.url, provider, log, config }),
    config,
    provider,
  };
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() >= deadline) throw new Error(`condition did not become true within ${timeoutMs} ms`);
    await delay(25);
  }
}

async function waitForSandbox(provider: FakeProvider, runId: string): Promise<void> {
  await waitFor(async () => {
    const run = await getRun(db.pool, runId);
    return run?.sandboxId === `fake-${runId}` && provider.byRunId(runId) !== undefined;
  });
}

async function hasQueuedRetry(taskId: string): Promise<boolean> {
  const { rows } = await db.pool.query(
    "SELECT id FROM runs WHERE task_id = $1 AND attempt = 2 AND status = 'QUEUED'",
    [taskId],
  );
  return rows.length === 1;
}

it("claims a queued run and provisions its sandbox", async () => {
  const { orch, config, provider } = setup();
  const { taskId, runId } = await seedRun(db.pool);
  try {
    await orch.start();
    await waitForSandbox(provider, runId);
    const sandbox = provider.byRunId(runId);
    expect(sandbox?.spec.env).toMatchObject({
      RUN_ID: runId,
      GATEWAY_URL: config.sandboxEnv.gatewayUrl,
      LLM_BASE_URL: config.sandboxEnv.llmBaseUrl,
      GIT_BASE_URL: config.sandboxEnv.gitBaseUrl,
      AGENT_MODEL: config.sandboxEnv.agentModel,
    });
    expect(await verifyRunToken(config.runTokenSecret, sandbox?.spec.env.RUN_TOKEN)).toMatchObject({ runId });
    expect(sandbox?.spec.labels).toMatchObject({ "ca.task_id": taskId });
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "PROVISIONING", workerId: config.workerId });
  } finally {
    await orch.stop();
  }
});

it("never double-claims across replicas", async () => {
  const provider = new FakeProvider();
  const replicas = Array.from({ length: 3 }, () => setup(provider));
  const runIds = await Promise.all(
    Array.from({ length: 30 }, async (_, i) => (await seedRun(db.pool, { ownerId: `owner-${i}` })).runId),
  );
  const workerIds = replicas.map(({ config }) => config.workerId);
  const provisioned = async () => {
    const { rows } = await db.pool.query<{ workerId: string }>(
      `SELECT worker_id AS "workerId" FROM runs WHERE id = ANY($1::uuid[]) AND sandbox_id IS NOT NULL`,
      [runIds],
    );
    return rows;
  };

  try {
    await Promise.all(replicas.map(({ orch }) => orch.start()));
    await waitFor(async () => (await provisioned()).length === runIds.length, 10_000);
    const creates = provider.calls.filter(({ op }) => op === "create");
    expect(creates).toHaveLength(30);
    expect(new Set(creates.map(({ arg }) => arg))).toEqual(new Set(runIds));
    for (const { workerId } of await provisioned()) expect(workerIds).toContain(workerId);
  } finally {
    await Promise.all(replicas.map(({ orch }) => orch.stop()));
  }
});

it("a failed create fails the run and queues a retry", async () => {
  const { orch, provider } = setup(new FakeProvider(), { maxConcurrent: 1 });
  provider.failNextCreate = new Error("no capacity");
  const { taskId, runId } = await seedRun(db.pool);
  try {
    await orch.start();
    await waitFor(async () => {
      const run = await getRun(db.pool, runId);
      return (
        run?.status === "FAILED" && run.errorCode === "provision_failed" && (await hasQueuedRetry(taskId))
      );
    });
  } finally {
    await orch.stop();
  }
});

it("a cancel destroys the sandbox and ends CANCELLED", async () => {
  const { orch, provider } = setup();
  try {
    await orch.start();
    const { runId } = await seedRun(db.pool);
    await waitForSandbox(provider, runId);
    await transition(db.pool, { runId, to: "CANCELLING" });

    await waitFor(async () => {
      const run = await getRun(db.pool, runId);
      return run?.status === "CANCELLED" && !provider.byRunId(runId) && !orch.ownedRunIds.includes(runId);
    });
  } finally {
    await orch.stop();
  }
});

it("a run that failed elsewhere has its sandbox destroyed", async () => {
  const { orch, provider } = setup();
  try {
    await orch.start();
    const { runId } = await seedRun(db.pool);
    await waitForSandbox(provider, runId);
    await transition(db.pool, { runId, to: "RUNNING" });
    await failRun(db.pool, { runId, code: "refused", message: "x" });

    await waitFor(() => !provider.byRunId(runId) && !orch.ownedRunIds.includes(runId));
  } finally {
    await orch.stop();
  }
});

it("destroys the sandbox when failure commits during the reconcile lease check", async () => {
  const { orch, provider } = setup();
  const { runId } = await seedRun(db.pool);
  await orch.claimOnce();
  await orch.idle();
  expect(provider.byRunId(runId)).toBeDefined();
  expect(await transition(db.pool, { runId, to: "RUNNING" })).toMatchObject({ status: "RUNNING" });

  const { stillLeased } = dbOperations;
  const checkLease = vi.spyOn(dbOperations, "stillLeased").mockImplementationOnce(async (...args) => {
    await failRun(db.pool, { runId, code: "refused", message: "x" });
    return stillLeased(...args);
  });
  try {
    await orch.reconcile(runId);
    expect(checkLease).toHaveBeenCalledOnce();
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FAILED" });
    expect(provider.byRunId(runId)).toBeUndefined();
    expect(orch.ownedRunIds).not.toContain(runId);
  } finally {
    checkLease.mockRestore();
    await orch.stop();
  }
});

it("FINALIZING destroys the sandbox but keeps the lease", async () => {
  const { orch, provider } = setup();
  try {
    await orch.start();
    const { runId } = await seedRun(db.pool);
    await waitForSandbox(provider, runId);
    await transition(db.pool, { runId, to: "RUNNING" });
    await transition(db.pool, { runId, to: "FINALIZING" });

    await waitFor(() => !provider.byRunId(runId));
    expect(orch.ownedRunIds).toContain(runId);
    await orch.heartbeatOnce();
    const { rows } = await db.pool.query<{ renewed: boolean }>(
      "SELECT lease_expires_at > now() + interval '20 s' AS renewed FROM runs WHERE id = $1",
      [runId],
    );
    expect(rows[0]?.renewed).toBe(true);
  } finally {
    await orch.stop();
  }
});

it("a lost lease is dropped without side effects", async () => {
  const { orch, provider } = setup();
  const { runId } = await seedRun(db.pool);
  await orch.claimOnce();
  await orch.idle();

  await db.pool.query("UPDATE runs SET worker_id = 'someone-else' WHERE id = $1", [runId]);
  await orch.heartbeatOnce();
  await orch.idle();

  expect(orch.ownedRunIds).not.toContain(runId);
  expect(provider.byRunId(runId)).toBeDefined();
  expect(provider.calls).not.toContainEqual({ op: "destroy", arg: `fake-${runId}` });
});

it("the watchdog times out a run past its deadline", async () => {
  const { orch, provider } = setup();
  const { runId } = await seedRun(db.pool);
  await orch.claimOnce();
  await orch.idle();

  await db.pool.query("UPDATE runs SET deadline_at = now() - interval '1 minute' WHERE id = $1", [runId]);
  await orch.watchdogOnce();
  await orch.idle();

  expect(await getRun(db.pool, runId)).toMatchObject({ status: "TIMED_OUT", errorCode: "deadline_exceeded" });
  expect(provider.byRunId(runId)).toBeUndefined();
});

it("the watchdog fails a provision that never connected, and retries it", async () => {
  const { orch, provider } = setup();
  const { runId, taskId } = await seedRun(db.pool);
  await orch.claimOnce();
  await orch.idle();

  await db.pool.query("UPDATE runs SET started_at = now() - interval '3 minutes' WHERE id = $1", [runId]);
  await orch.watchdogOnce();
  await orch.idle();

  expect(await getRun(db.pool, runId)).toMatchObject({ status: "FAILED", errorCode: "provision_timeout" });
  expect(provider.byRunId(runId)).toBeUndefined();
  expect(await hasQueuedRetry(taskId)).toBe(true);
});

it("a cancel that lands while the sandbox is being created", async () => {
  const { orch, provider } = setup(new FakeProvider({ createDelayMs: 300 }));
  const { runId } = await seedRun(db.pool);
  await orch.claimOnce();
  await expect.poll(() => provider.calls).toContainEqual({ op: "create", arg: runId });
  await transition(db.pool, { runId, to: "CANCELLING" });
  await orch.reconcile(runId);
  expect(await getRun(db.pool, runId)).toMatchObject({ status: "CANCELLING" });
  await orch.idle();

  expect(await getRun(db.pool, runId)).toMatchObject({ status: "CANCELLED" });
  expect(provider.byRunId(runId)).toBeUndefined();
  expect(provider.calls).toContainEqual({ op: "destroy", arg: `fake-${runId}` });
});

it("stop releases leases", async () => {
  const { orch, provider } = setup();
  const runIds: string[] = [];
  try {
    await orch.start();
    for (let i = 0; i < 2; i++) runIds.push((await seedRun(db.pool)).runId);
    await Promise.all(runIds.map((id) => waitForSandbox(provider, id)));
  } finally {
    await orch.stop();
  }

  const { rows } = await db.pool.query<{ expired: boolean }>(
    "SELECT lease_expires_at <= now() AS expired FROM runs WHERE id = ANY($1::uuid[])",
    [runIds],
  );
  expect(rows).toEqual([{ expired: true }, { expired: true }]);
  for (const id of runIds) expect(provider.byRunId(id)).toBeDefined();
});

it("a late create for a run that is no longer ours is left alone", async () => {
  const { orch, provider } = setup(new FakeProvider({ createDelayMs: 300 }));
  const { runId } = await seedRun(db.pool);
  await orch.claimOnce();
  // Lose the lease only once the create is in flight, or the pre-create lease check skips it.
  await expect.poll(() => provider.calls).toContainEqual({ op: "create", arg: runId });
  await db.pool.query("UPDATE runs SET worker_id = 'someone-else' WHERE id = $1", [runId]);
  await orch.idle();

  expect(provider.byRunId(runId)).toBeDefined();
  expect(provider.calls).not.toContainEqual({ op: "destroy", arg: `fake-${runId}` });
  expect(orch.ownedRunIds).not.toContain(runId);
});

it.each(["RUNNING", "PROVISIONING"] as const)(
  "recovers a %s run when the owner stops and the sandbox is alive",
  async (status) => {
    const first = setup();
    const next = setup(first.provider);
    const { runId, taskId } = await seedRun(db.pool);
    await first.orch.claimOnce();
    await first.orch.idle();
    if (status === "RUNNING") {
      await transition(db.pool, { runId, to: "RUNNING" });
      // The sandbox said hello before the old worker saved its ID.
      await db.pool.query("UPDATE runs SET sandbox_id = NULL WHERE id = $1", [runId]);
    }
    await first.orch.stop();
    await next.orch.claimOnce();
    await next.orch.idle();
    const run = await getRun(db.pool, runId);
    expect(run?.workerId).toBe(next.config.workerId);
    if (status === "RUNNING") {
      expect(run).toMatchObject({ status, sandboxId: `fake-${runId}` });
      expect(next.provider.byRunId(runId)?.status).toBe("running");
    } else {
      expect(run).toMatchObject({ status: "FAILED", errorCode: "lost_worker" });
      expect(await hasQueuedRetry(taskId)).toBe(true);
      expect(next.provider.byRunId(runId)).toBeUndefined();
    }
    expect(next.provider.calls.filter(({ op }) => op === "create")).toHaveLength(1);
    await next.orch.stop();
  },
);

it.each(["RUNNING", "PROVISIONING"] as const)(
  "retries an expired %s run with a lost sandbox",
  async (status) => {
    const first = setup();
    const next = setup(first.provider);
    const { runId, taskId } = await seedRun(db.pool);
    await first.orch.claimOnce();
    await first.orch.idle();
    if (status === "RUNNING") await transition(db.pool, { runId, to: "RUNNING" });
    first.provider.setStatus(`fake-${runId}`, "exited");
    await releaseLeases(db.pool, first.config.workerId, [runId]);

    await next.orch.claimOnce();
    await next.orch.idle();
    expect(await getRun(db.pool, runId)).toMatchObject({
      workerId: next.config.workerId,
      status: "FAILED",
      errorCode: "sandbox_lost",
    });
    expect(next.provider.byRunId(runId)).toBeUndefined();
    expect(await hasQueuedRetry(taskId)).toBe(true);
  },
);

it("detects an exited RUNNING sandbox while the original worker is still alive", async () => {
  const { orch, provider } = setup();
  const { runId, taskId } = await seedRun(db.pool);
  await orch.claimOnce();
  await orch.idle();
  await transition(db.pool, { runId, to: "RUNNING" });
  provider.setStatus(`fake-${runId}`, "exited");

  await orch.heartbeatOnce();
  await orch.idle();
  expect(await getRun(db.pool, runId)).toMatchObject({ status: "FAILED", errorCode: "sandbox_lost" });
  expect(await hasQueuedRetry(taskId)).toBe(true);
});

it("adopts CANCELLING and waits for a failed destroy to succeed before writing CANCELLED", async () => {
  class FailOnceProvider extends FakeProvider {
    private fail = true;
    override async destroy(id: string): Promise<void> {
      if (this.fail) {
        this.fail = false;
        throw new Error("provider unavailable");
      }
      return super.destroy(id);
    }
  }
  const first = setup(new FailOnceProvider());
  const next = setup(first.provider);
  const { runId } = await seedRun(db.pool);
  await first.orch.claimOnce();
  await first.orch.idle();
  await transition(db.pool, { runId, to: "RUNNING" });
  await transition(db.pool, { runId, to: "CANCELLING" });
  await releaseLeases(db.pool, first.config.workerId, [runId]);
  await db.pool.query("UPDATE runs SET sandbox_id = NULL WHERE id = $1", [runId]);

  await next.orch.claimOnce();
  await next.orch.idle();
  expect(await getRun(db.pool, runId)).toMatchObject({
    workerId: next.config.workerId,
    status: "CANCELLING",
  });
  expect(next.provider.byRunId(runId)).toBeDefined();

  await next.orch.heartbeatOnce();
  await next.orch.idle();
  expect(await getRun(db.pool, runId)).toMatchObject({ status: "CANCELLED" });
  expect(next.provider.byRunId(runId)).toBeUndefined();
});

it("reaps expired orphan and terminal sandboxes while preserving young and active ones", async () => {
  const { orch, provider, config } = setup();
  const createLabeled = async (runId: string) => {
    await provider.create({ ...config.sandbox, runId, labels: {}, env: {} });
    const sandbox = provider.byRunId(runId);
    if (!sandbox) throw new Error("missing fake sandbox");
    return sandbox;
  };
  const orphan = await createLabeled(crypto.randomUUID());
  orphan.createdAt = new Date(0);
  const young = await createLabeled(crypto.randomUUID());
  const active = await seedRun(db.pool);
  const activeBox = await createLabeled(active.runId);
  activeBox.createdAt = new Date(0);
  await transition(db.pool, { runId: active.runId, to: "PROVISIONING" });
  const terminal = await seedRun(db.pool);
  const terminalBox = await createLabeled(terminal.runId);
  terminalBox.createdAt = new Date(0);
  await transition(db.pool, { runId: terminal.runId, to: "CANCELLED" });

  await orch.reapOnce();
  expect((await provider.list()).map(({ sandboxId }) => sandboxId)).toEqual([
    young.sandboxId,
    activeBox.sandboxId,
  ]);
});

it("reaps an orphan on this deployment and leaves the other deployment's sandbox running", async () => {
  const local = new DockerProvider({ deploymentId: crypto.randomUUID() });
  const foreign = new DockerProvider({ deploymentId: crypto.randomUUID() });
  const spec = {
    image: "postgres:18-alpine",
    cmd: ["sleep", "300"],
    network: "none",
    cpu: 1,
    memoryMb: 128,
    pidsLimit: 64,
    env: {},
    labels: {},
  };
  const own = await local.create({ ...spec, runId: crypto.randomUUID() });
  try {
    const otherRun = crypto.randomUUID();
    const other = await foreign.create({ ...spec, runId: otherRun });
    try {
      await expect(local.create({ ...spec, runId: otherRun })).rejects.toThrow(/different container/);
      const log = createLogger("deployment-reaper-test");
      await reapSandboxes(db.pool, local, log, 0, () => true);
      expect(await local.status(own.sandboxId)).toBe("missing");
      expect(await foreign.status(other.sandboxId)).toBe("running");
      expect(await local.list()).toEqual([]);
      await local.destroy(other.sandboxId);
      expect(await foreign.status(other.sandboxId)).toBe("running");
    } finally {
      await foreign.destroy(other.sandboxId);
    }
  } finally {
    await local.destroy(own.sandboxId);
  }
});

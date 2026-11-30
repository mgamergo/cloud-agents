import { setTimeout as delay } from "node:timers/promises";
import { failRun, getRun, transition } from "@ca/db";
import type { TestDb } from "@ca/db/testing";
import { seedRun, startTestDb } from "@ca/db/testing";
import { FakeProvider } from "@ca/sandbox-provider";
import { createLogger, verifyRunToken } from "@ca/server-kit";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { OrchestratorConfig } from "./config.ts";
import { Orchestrator } from "./orchestrator.ts";

let db: TestDb;

beforeAll(async () => {
  db = await startTestDb();
});

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.pool.query("UPDATE runs SET status = 'CANCELLED', finished_at = now() WHERE status = 'QUEUED'");
});

function setup(provider = new FakeProvider(), overrides: Partial<OrchestratorConfig> = {}) {
  const config: OrchestratorConfig = {
    workerId: `w-${crypto.randomUUID().slice(0, 8)}`,
    runTokenSecret: "s".repeat(32),
    sandbox: { image: "img", network: "none", cpu: 1, memoryMb: 256, pidsLimit: 64 },
    sandboxEnv: { gatewayUrl: "ws://gw", llmBaseUrl: "http://llm", gitBaseUrl: "http://git" },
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
  await transition(db.pool, { runId, to: "CANCELLING" });
  await orch.reconcile(runId);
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

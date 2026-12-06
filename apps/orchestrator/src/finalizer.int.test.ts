import { objectKeys } from "@ca/contracts";
import { getRun, releaseLeases, transition } from "@ca/db";
import { seedRun, startTestDb, type TestDb } from "@ca/db/testing";
import { FakeProvider } from "@ca/sandbox-provider";
import { createLogger, MemoryBlobStore } from "@ca/server-kit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configFromEnv, type OrchestratorConfig } from "./config.ts";
import { resultBranch } from "./finalize-git.ts";
import { Finalizer } from "./finalizer.ts";
import { fixPatch, repo, testRepository, workflowPatch } from "./finalizer-test-repo.ts";
import { Orchestrator } from "./orchestrator.ts";

describe.skipIf(process.platform === "win32")("run finalization", () => {
  let db: TestDb;
  let remote: Awaited<ReturnType<typeof testRepository>>;
  let blobs: MemoryBlobStore;
  let finalizer: Finalizer;
  const fetchReal = globalThis.fetch;
  const log = createLogger("finalizer-test");
  log.level = "silent";

  beforeAll(async () => {
    db = await startTestDb();
    remote = await testRepository();
  });

  afterAll(async () => {
    try {
      await remote?.close();
    } finally {
      await db?.stop();
    }
  });

  beforeEach(async () => {
    await db.pool.query("TRUNCATE tasks, runs, run_events, repo_grants");
    await db.pool.query(
      "INSERT INTO repo_grants (owner_id, repo_full_name, installation_id) VALUES ($1, $2, 1)",
      ["user-1", repo],
    );
    blobs = new MemoryBlobStore();
    finalizer = new Finalizer({
      pool: db.pool,
      github: remote.github,
      blobs,
      log,
      webUrl: "https://cloud-agents.example.com",
    });
  });
  afterEach(() => vi.restoreAllMocks());

  function replica(
    now = () => 0,
    provider = new FakeProvider(),
    overrides: Partial<OrchestratorConfig> = {},
  ) {
    const config = configFromEnv({ RUN_TOKEN_SECRET: "test-secret".padEnd(32, "0") });
    const orch = new Orchestrator({
      pool: db.pool,
      databaseUrl: db.url,
      provider,
      config: { ...config, ...overrides },
      finalizer,
      log,
      now,
    });
    return { orch, provider, workerId: config.workerId };
  }

  async function ready(
    patch: string | null = fixPatch,
    now?: () => number,
    overrides?: Partial<OrchestratorConfig>,
  ) {
    const worker = replica(now, undefined, overrides);
    const { runId } = await seedRun(db.pool, { repo, prompt: "Make add() add the inputs" });
    await worker.orch.claimOnce();
    await worker.orch.idle();
    const started = await transition(db.pool, { runId, to: "RUNNING", workerId: worker.workerId });
    expect(started).not.toBeNull();

    const transcriptObjectKey = objectKeys.transcript(runId);
    const diffObjectKey = patch === null ? null : objectKeys.diff(runId);
    const event = {
      runId,
      seq: 1,
      ts: new Date().toISOString(),
      type: "log",
      ephemeral: false,
      payload: { level: "info", message: "recovered from transcript" },
    };
    await blobs.put(transcriptObjectKey, `${JSON.stringify(event)}\n`);
    if (patch !== null && diffObjectKey) await blobs.put(diffObjectKey, patch);
    const done = await transition(db.pool, {
      runId,
      to: "FINALIZING",
      set: {
        transcriptObjectKey,
        diffObjectKey,
        baseSha: remote.baseSha,
        summary: "Fix addition",
        changedFiles: [],
      },
    });
    expect(done).not.toBeNull();
    return { ...worker, runId, branch: resultBranch(runId) };
  }

  async function verifySuccess(runId: string, branch: string) {
    const run = await getRun(db.pool, runId);
    expect(run).toMatchObject({
      status: "SUCCEEDED",
      resultBranch: branch,
      prUrl: expect.stringMatching(/\/pull\/\d+$/),
    });
    expect(await remote.pulls(branch)).toMatchObject([
      {
        draft: true,
        html_url: run?.prUrl,
        title: expect.stringMatching(/^Make add\(\) add the inputs \(.+\)$/),
        body: expect.stringContaining("src/math.js"),
      },
    ]);
  }

  async function verifyUnpublished(branch: string) {
    expect(await remote.git("for-each-ref", "--format=%(refname)", `refs/heads/${branch}`)).toBe("");
    expect(await remote.pulls(branch)).toEqual([]);
  }

  it("finalizes an owned run, records the PR, and reconciles missing transcript events", async () => {
    const { orch, runId, branch, provider } = await ready();
    await orch.reconcile(runId);
    await verifySuccess(runId, branch);
    expect(provider.byRunId(runId)).toBeUndefined();
    const { rows } = await db.pool.query("SELECT payload FROM run_events WHERE run_id = $1", [runId]);
    expect(rows).toEqual([{ payload: { level: "info", message: "recovered from transcript" } }]);
  });

  it("converges when finalize runs concurrently and then again after success", async () => {
    const { runId, branch, workerId } = await ready();
    const results = await Promise.all([
      finalizer.attempt(runId, workerId, () => true),
      finalizer.attempt(runId, workerId, () => true),
    ]);
    expect(results.sort()).toEqual(["finished", "lost"]);
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("lost");
    await verifySuccess(runId, branch);
    const { rows } = await db.pool.query("SELECT type FROM run_events WHERE run_id = $1", [runId]);
    expect(rows).toEqual([{ type: "log" }]);
  });

  it("adopts an expired run interrupted between push and PR creation and reuses the commit", async () => {
    const { runId, branch, workerId, provider } = await ready();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/pulls") && init?.method === "POST") throw new Error("connection lost");
      return fetchReal(input, init);
    });
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("retry");
    fetchSpy.mockRestore();
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FINALIZING", prUrl: null });
    const pushed = await remote.git("rev-parse", `refs/heads/${branch}`);
    expect(await remote.pulls(branch)).toEqual([]);

    await releaseLeases(db.pool, workerId, [runId]);
    const adopted = replica(undefined, provider);
    const sandbox = provider.byRunId(runId);
    if (!sandbox) throw new Error("the original sandbox is missing");
    sandbox.createdAt = new Date(0);
    vi.spyOn(provider, "destroy").mockRejectedValueOnce(new Error("provider unavailable"));
    await adopted.orch.claimOnce();
    await adopted.orch.idle();
    await verifySuccess(runId, branch);
    expect(provider.byRunId(runId)).toBeDefined();
    await adopted.orch.reapOnce();
    expect(provider.byRunId(runId)).toBeUndefined();
    expect(await getRun(db.pool, runId)).toMatchObject({ workerId: adopted.workerId });
    expect(await remote.git("rev-parse", `refs/heads/${branch}`)).toBe(pushed);
  });

  it("fails policy violations before publishing even when the sandbox omitted the changed path", async () => {
    const { orch, runId, branch } = await ready(workflowPatch);
    await orch.reconcile(runId);
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "FAILED",
      errorCode: "policy_workflow_change",
    });
    await verifyUnpublished(branch);
  });

  it("fails with repo_grant_revoked if the grant is deleted before Git publication", async () => {
    const { runId, branch, workerId } = await ready();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetchReal(input, init);
      if (String(input).includes("/access_tokens") && init?.method === "POST") {
        await db.pool.query("DELETE FROM repo_grants WHERE owner_id = $1", ["user-1"]);
      }
      return response;
    });
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("finished");
    fetchSpy.mockRestore();
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "FAILED",
      errorCode: "repo_grant_revoked",
      resultBranch: null,
      prUrl: null,
    });
    await verifyUnpublished(branch);
  });

  it("a finalizer that loses its lease before the push publishes nothing", async () => {
    const { runId, branch, workerId } = await ready();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetchReal(input, init);
      if (String(input).includes("/access_tokens") && init?.method === "POST") {
        await db.pool.query("UPDATE runs SET worker_id = 'new-owner' WHERE id = $1", [runId]);
      }
      return response;
    });
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("lost");
    vi.restoreAllMocks();
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "FINALIZING",
      workerId: "new-owner",
      prUrl: null,
    });
    await verifyUnpublished(branch);
  });

  it("a finalizer that loses its lease during the pull lookup opens no PR", async () => {
    const { runId, branch, workerId } = await ready();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetchReal(input, init);
      if (String(input).includes("/pulls?") && init?.method === "GET") {
        await db.pool.query("UPDATE runs SET worker_id = 'new-owner' WHERE id = $1", [runId]);
      }
      return response;
    });
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("lost");
    vi.restoreAllMocks();
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FINALIZING", prUrl: null });
    // The branch is already pushed by then; the new owner reuses it, as in the adoption test.
    expect(await remote.pulls(branch)).toEqual([]);
  });

  it("a finalizer whose lease expires during PR creation cannot record the result", async () => {
    const { runId, branch, workerId } = await ready();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetchReal(input, init);
      if (String(input).endsWith("/pulls") && init?.method === "POST") {
        await releaseLeases(db.pool, workerId, [runId]);
      }
      return response;
    });
    expect(await finalizer.attempt(runId, workerId, () => true)).toBe("lost");
    vi.restoreAllMocks();
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "FINALIZING",
      prUrl: null,
      resultBranch: null,
    });
    expect(await remote.pulls(branch)).toMatchObject([{ draft: true }]);
    const adopted = replica();
    await adopted.orch.claimOnce();
    await adopted.orch.idle();
    await verifySuccess(runId, branch);
  });

  it("fails a permanent GitHub access error before pushing", async () => {
    const { orch, runId, branch } = await ready();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 403 }));
    await orch.reconcile(runId);
    fetchSpy.mockRestore();
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "FAILED",
      errorCode: "github_access_denied",
    });
    await verifyUnpublished(branch);
  });

  it("retries a transient GitHub response in place through the heartbeat", async () => {
    let now = 0;
    const { orch, runId, branch } = await ready(fixPatch, () => now);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }));
    await orch.reconcile(runId);
    expect(await getRun(db.pool, runId)).toMatchObject({ status: "FINALIZING", errorCode: null });
    fetchSpy.mockRestore();
    await verifyUnpublished(branch);
    now = 2_000;
    await orch.heartbeatOnce();
    await orch.idle();
    await verifySuccess(runId, branch);
    const { rows } = await db.pool.query("SELECT attempt FROM runs");
    expect(rows).toEqual([{ attempt: 1 }]);
  });

  it("expires an adopted finalization during an outage without blocking new sandbox work", async () => {
    const { orch, runId, workerId, provider } = await ready(fixPatch, undefined, { maxConcurrent: 1 });
    let respond: (response: Response) => void = () => {};
    const response = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockReturnValue(response);
    const job = orch.reconcile(runId);
    try {
      await expect.poll(() => fetchSpy.mock.calls.length).toBeGreaterThan(0);
      const newRun = await seedRun(db.pool);
      await orch.claimOnce();
      await expect.poll(async () => (await getRun(db.pool, newRun.runId))?.sandboxId).toBeTruthy();

      await db.pool.query(
        "UPDATE runs SET finalizing_started_at = now() - interval '6 minutes' WHERE id = $1",
        [runId],
      );
      await releaseLeases(db.pool, workerId, [runId]);
      const adopted = replica(undefined, provider);
      await adopted.orch.claimOnce();
      await adopted.orch.idle();
      await adopted.orch.watchdogOnce();
      await adopted.orch.idle();

      expect(await getRun(db.pool, runId)).toMatchObject({
        workerId: adopted.workerId,
        status: "FAILED",
        errorCode: "finalize_deadline_exceeded",
      });
      const { rows } = await db.pool.query(
        "SELECT attempt FROM runs WHERE task_id = (SELECT task_id FROM runs WHERE id = $1)",
        [runId],
      );
      expect(rows).toEqual([{ attempt: 1 }]);
    } finally {
      respond(new Response(null, { status: 503 }));
      await job;
    }
  });

  it("succeeds without publishing when there is no diff", async () => {
    const { orch, runId, branch } = await ready(null);
    await orch.reconcile(runId);
    expect(await getRun(db.pool, runId)).toMatchObject({
      status: "SUCCEEDED",
      prUrl: null,
      resultBranch: null,
    });
    await verifyUnpublished(branch);
  });
});

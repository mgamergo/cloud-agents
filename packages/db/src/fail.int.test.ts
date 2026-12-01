import { MAX_ATTEMPTS } from "@ca/contracts";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { failRun } from "./fail.ts";
import { getRun, transition } from "./runs.ts";
import { seedRun, startTestDb, type TestDb } from "./testing.ts";

let db: TestDb;

beforeAll(async () => {
  db = await startTestDb();
});

afterAll(async () => {
  await db?.stop();
});

async function runningRun() {
  const { runId, taskId } = await seedRun(db.pool);
  await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
  await transition(db.pool, { runId, to: "RUNNING" });
  return { runId, taskId };
}

describe("failRun", () => {
  it("fails a run without retrying a refusal", async () => {
    const { runId } = await runningRun();
    const result = await failRun(db.pool, { runId, code: "refused", message: "refusal" });
    expect(result.run?.status).toBe("FAILED");
    expect(result.retryRunId).toBeNull();
    expect((await getRun(db.pool, runId))?.errorCode).toBe("refused");
  });

  it("queues the next attempt with a delay for a retryable failure", async () => {
    const { runId, taskId } = await runningRun();
    const result = await failRun(db.pool, { runId, code: "sandbox_lost", message: "gone" });
    expect(result.run?.status).toBe("FAILED");
    const retryRunId = result.retryRunId;
    if (!retryRunId) throw new Error("expected a retry");
    expect(await getRun(db.pool, retryRunId)).toMatchObject({ taskId, attempt: 2, status: "QUEUED" });
    const next = await getRun(db.pool, retryRunId);
    if (!next || !result.run?.finishedAt) throw new Error("retry is missing its schedule");
    const wait = next.availableAt.getTime() - result.run.finishedAt.getTime();
    expect(wait).toBeGreaterThanOrEqual(30_000);
    expect(wait).toBeLessThan(41_000);

    await transition(db.pool, { runId: next.id, to: "PROVISIONING" });
    const secondFailure = await failRun(db.pool, { runId: next.id, code: "sandbox_lost", message: "gone" });
    if (!secondFailure.retryRunId || !secondFailure.run?.finishedAt)
      throw new Error("expected a third attempt");
    const third = await getRun(db.pool, secondFailure.retryRunId);
    if (!third) throw new Error("third attempt is missing");
    expect(third.attempt).toBe(3);
    const secondWait = third.availableAt.getTime() - secondFailure.run.finishedAt.getTime();
    expect(secondWait).toBeGreaterThanOrEqual(60_000);
    expect(secondWait).toBeLessThan(71_000);
  });

  it("does not queue a retry after the last attempt", async () => {
    const { taskId } = await seedRun(db.pool);
    const runId = uuidv7();
    await db.pool.query("INSERT INTO runs (id, task_id, attempt) VALUES ($1, $2, $3)", [
      runId,
      taskId,
      MAX_ATTEMPTS,
    ]);
    const result = await failRun(db.pool, { runId, code: "sandbox_lost", message: "gone" });
    expect(result.run).toMatchObject({ status: "FAILED", errorCode: "retry_exhausted" });
    expect(result.run?.errorMessage).toContain("sandbox_lost");
    expect(result.retryRunId).toBeNull();
  });

  it("returns a no-op on repeated failures and creates only one retry", async () => {
    const { runId, taskId } = await runningRun();
    const args = { runId, code: "sandbox_lost", message: "gone" } as const;
    expect((await failRun(db.pool, args)).retryRunId).toEqual(expect.any(String));
    expect(await failRun(db.pool, args)).toEqual({ run: null, retryRunId: null });
    const { rows } = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM runs WHERE task_id = $1 AND attempt = 2",
      [taskId],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("can time out a RUNNING run", async () => {
    const { runId } = await runningRun();
    const result = await failRun(db.pool, {
      runId,
      code: "deadline_exceeded",
      message: "deadline reached",
      to: "TIMED_OUT",
      from: ["RUNNING"],
    });
    expect(result.run?.status).toBe("TIMED_OUT");
  });
});

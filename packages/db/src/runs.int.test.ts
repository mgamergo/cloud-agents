import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { getRun, transition } from "./runs.ts";
import { seedRun, startTestDb, type TestDb } from "./testing.ts";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db?.stop();
});

describe("migrations", () => {
  it("are idempotent and safe to run concurrently", async () => {
    const results = await Promise.all([migrate(db.pool), migrate(db.pool), migrate(db.pool)]);
    expect(results.flat()).toEqual([]);
  });
});

describe("transition (compare-and-set)", () => {
  it("moves a run along a legal edge and stamps finished_at on terminal states", async () => {
    const { runId } = await seedRun(db.pool);
    const claimed = await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w1" } });
    expect(claimed?.status).toBe("PROVISIONING");
    const failed = await transition(db.pool, {
      runId,
      to: "FAILED",
      workerId: "w1",
      set: { errorCode: "sandbox_lost" },
    });
    expect(failed?.status).toBe("FAILED");
    expect(failed?.finishedAt).toBeInstanceOf(Date);
    expect(failed?.leaseExpiresAt).toBeNull();
  });

  it("returns null when the run is not in an allowed source state", async () => {
    const { runId } = await seedRun(db.pool);
    expect(await transition(db.pool, { runId, to: "SUCCEEDED" })).toBeNull();
    expect((await getRun(db.pool, runId))?.status).toBe("QUEUED");
  });

  it("is fenced by worker_id: a stale owner cannot write", async () => {
    const { runId } = await seedRun(db.pool);
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "new-owner" } });
    expect(await transition(db.pool, { runId, to: "FAILED", workerId: "old-owner" })).toBeNull();
    expect((await getRun(db.pool, runId))?.status).toBe("PROVISIONING");
  });

  it("lets exactly one of two racing writers win", async () => {
    const { runId } = await seedRun(db.pool);
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
    await transition(db.pool, { runId, to: "RUNNING" });
    // The user cancels in the same instant the agent finishes.
    const [cancel, finish] = await Promise.all([
      transition(db.pool, { runId, to: "CANCELLING" }),
      transition(db.pool, { runId, to: "FINALIZING" }),
    ]);
    expect([cancel, finish].filter(Boolean)).toHaveLength(1);
  });

  it("publishes status changes on NOTIFY channels", async () => {
    const listener = new pg.Client({ connectionString: db.url });
    await listener.connect();
    const got: { channel: string; payload: string | undefined }[] = [];
    listener.on("notification", (n) => got.push({ channel: n.channel, payload: n.payload }));
    await listener.query("LISTEN run_status");
    await listener.query("LISTEN run_queued");
    await listener.query("LISTEN run_cancel");

    const { runId, taskId } = await seedRun(db.pool, { ownerId: "alice" });
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
    await transition(db.pool, { runId, to: "CANCELLING" });
    await new Promise((r) => setTimeout(r, 200));
    await listener.end();

    const mine = got.filter((n) => n.payload?.includes(runId));
    expect(mine.map((n) => n.channel)).toEqual([
      "run_status",
      "run_queued",
      "run_status",
      "run_status",
      "run_cancel",
    ]);
    expect(JSON.parse(mine[0]?.payload ?? "{}")).toEqual({
      runId,
      taskId,
      ownerId: "alice",
      status: "QUEUED",
    });
  });
});

describe("transition guards", () => {
  it("refuses an explicit source state that the state machine does not allow", async () => {
    const { runId } = await seedRun(db.pool);
    await expect(transition(db.pool, { runId, to: "RUNNING", from: ["SUCCEEDED"] })).rejects.toThrow(
      /illegal/,
    );
  });

  it("assigns lease_expires_at once even when a terminal transition also sets it", async () => {
    const { runId } = await seedRun(db.pool);
    const r = await transition(db.pool, {
      runId,
      to: "FAILED",
      set: { leaseExpiresAt: null, errorCode: "agent_error" },
    });
    expect(r?.status).toBe("FAILED");
  });
});

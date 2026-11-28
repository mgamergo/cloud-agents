import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { claimNext } from "./claim.ts";
import { seedRun, startTestDb, type TestDb } from "./testing.ts";

const options = {
  workerId: "w1",
  leaseSeconds: 30,
  deadlineMinutes: 60,
  perOwnerLimit: 3,
  deferSeconds: 60,
};

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
});
beforeEach(async () => {
  await db.pool.query("UPDATE runs SET status = 'CANCELLED', finished_at = now() WHERE status = 'QUEUED'");
});
afterAll(async () => {
  await db?.stop();
});

it("claims the oldest available run and sets the lease, deadline and owner", async () => {
  const now = Date.now();
  await seedRun(db.pool, { ownerId: "first-claim", availableAt: new Date(now - 1000) });
  const { runId } = await seedRun(db.pool, { ownerId: "first-claim", availableAt: new Date(now - 2000) });

  expect(await claimNext(db.pool, options)).toMatchObject({
    kind: "claimed",
    run: { id: runId, status: "PROVISIONING", workerId: "w1", startedAt: expect.any(Date) },
  });
  const { rows } = await db.pool.query(
    `SELECT lease_expires_at BETWEEN now() + interval '25 seconds' AND now() + interval '35 seconds' AS lease,
            deadline_at BETWEEN now() + interval '59 minutes' AND now() + interval '61 minutes' AS deadline
       FROM runs WHERE id = $1`,
    [runId],
  );
  expect(rows).toEqual([{ lease: true, deadline: true }]);
});

it("ignores runs that are not yet available", async () => {
  await seedRun(db.pool, { availableAt: new Date(Date.now() + 3_600_000) });
  expect(await claimNext(db.pool, options)).toEqual({ kind: "empty" });
});

it("never claims the same run twice under concurrency", async () => {
  const seededIds: string[] = [];
  for (let i = 0; i < 100; i++) {
    const { runId } = await seedRun(db.pool, { ownerId: `distinct-owner-${i}` });
    seededIds.push(runId);
  }

  const results = await Promise.all(
    Array.from({ length: 5 }, async (_, replica) => {
      const claimedIds: string[] = [];
      while (true) {
        const claim = await claimNext(db.pool, { ...options, workerId: `worker-${replica}` });
        if (claim.kind === "empty") return claimedIds;
        if (claim.kind === "claimed") claimedIds.push(claim.run.id);
      }
    }),
  );
  const claimedIds = results.flat();
  expect(new Set(claimedIds)).toEqual(new Set(seededIds));
  expect(claimedIds).toHaveLength(100);

  const { rows } = await db.pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM runs WHERE id = ANY($1::uuid[]) AND status = 'PROVISIONING'",
    [seededIds],
  );
  expect(rows).toEqual([{ n: 100 }]);
});

it("enforces the per-owner limit under concurrency", async () => {
  const ownerId = "limited-owner";
  for (let i = 0; i < 10; i++) {
    await seedRun(db.pool, { ownerId });
  }

  await Promise.all(
    Array.from({ length: 5 }, async (_, replica) => {
      for (let i = 0; i < 10; i++) {
        const claim = await claimNext(db.pool, { ...options, workerId: `worker-${replica}` });
        if (claim.kind === "empty") return;
      }
    }),
  );

  const { rows } = await db.pool.query<{ provisioning: number; deferred: number }>(
    `SELECT count(*) FILTER (WHERE r.status = 'PROVISIONING')::int AS provisioning,
            count(*) FILTER (WHERE r.status = 'QUEUED' AND r.available_at > now())::int AS deferred
       FROM runs r JOIN tasks t ON t.id = r.task_id WHERE t.owner_id = $1`,
    [ownerId],
  );
  expect(rows).toEqual([{ provisioning: 3, deferred: 7 }]);
});

it("a deferred run does not block other owners", async () => {
  const ownerId = "owner-a";
  for (let i = 0; i < options.perOwnerLimit; i++) {
    const { runId } = await seedRun(db.pool, { ownerId });
    expect(await claimNext(db.pool, options)).toMatchObject({ kind: "claimed", run: { id: runId } });
  }
  const now = Date.now();
  const { runId: deferredId } = await seedRun(db.pool, { ownerId, availableAt: new Date(now - 2000) });
  const { runId: otherId } = await seedRun(db.pool, {
    ownerId: "owner-b",
    availableAt: new Date(now - 1000),
  });

  expect(await claimNext(db.pool, options)).toEqual({ kind: "deferred", runId: deferredId });
  expect(await claimNext(db.pool, options)).toMatchObject({ kind: "claimed", run: { id: otherId } });
});

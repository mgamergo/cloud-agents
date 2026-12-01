import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { claimNext } from "./claim.ts";
import { ownership, releaseLeases, renewLeases, saveSandboxId } from "./leases.ts";
import { transition } from "./runs.ts";
import { seedRun, startTestDb, type TestDb } from "./testing.ts";
import { failStalled, findOverdue } from "./watchdog.ts";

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

async function seedClaimedRun(ownerId: string, workerId = "w1"): Promise<string> {
  const { runId } = await seedRun(db.pool, { ownerId });
  expect(
    await claimNext(db.pool, {
      workerId,
      leaseSeconds: 30,
      deadlineMinutes: 60,
      perOwnerLimit: 3,
      deferSeconds: 10,
    }),
  ).toMatchObject({ kind: "claimed", run: { id: runId } });
  return runId;
}

it("renews only runs this worker still owns", async () => {
  const owned = await seedClaimedRun("renew-owner");
  const stolen = await seedClaimedRun("renew-owner");
  await db.pool.query("UPDATE runs SET worker_id = 'w2' WHERE id = $1", [stolen]);
  await db.pool.query(
    "UPDATE runs SET lease_expires_at = now() + interval '1 second' WHERE id = ANY($1::uuid[])",
    [[owned, stolen]],
  );

  expect(await renewLeases(db.pool, "w1", [owned, stolen], 30)).toEqual([
    { id: owned, status: "PROVISIONING", sandboxId: null },
  ]);
  expect(await ownership(db.pool, [owned, stolen])).toEqual(
    expect.arrayContaining([
      { id: owned, status: "PROVISIONING", workerId: "w1", sandboxId: null },
      { id: stolen, status: "PROVISIONING", workerId: "w2", sandboxId: null },
    ]),
  );
  const { rows } = await db.pool.query(
    `SELECT id, lease_expires_at BETWEEN now() + interval '25 seconds' AND now() + interval '35 seconds' AS renewed
       FROM runs WHERE id = ANY($1::uuid[])`,
    [[owned, stolen]],
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: owned, renewed: true },
      { id: stolen, renewed: false },
    ]),
  );
});

it("cannot renew, save or release after the lease expired, before another worker takes it", async () => {
  const runId = await seedClaimedRun("expired-owner");
  await db.pool.query("UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
    runId,
  ]);
  expect(await renewLeases(db.pool, "w1", [runId], 30)).toEqual([]);
  expect(await saveSandboxId(db.pool, runId, "w1", "stale-sandbox")).toBeNull();
  expect(await releaseLeases(db.pool, "w1", [runId])).toBe(0);
});

it("does not renew finished runs", async () => {
  const runId = await seedClaimedRun("finished-owner");
  await transition(db.pool, { runId, to: "FAILED" });

  expect(await renewLeases(db.pool, "w1", [runId], 30)).toEqual([]);
  expect(await ownership(db.pool, [runId])).toEqual([
    { id: runId, status: "FAILED", workerId: "w1", sandboxId: null },
  ]);
});

it("saveSandboxId is fenced", async () => {
  const runId = await seedClaimedRun("sandbox-owner");
  expect(await saveSandboxId(db.pool, runId, "w1", "sandbox-1")).toBe("PROVISIONING");
  expect(await saveSandboxId(db.pool, runId, "w2", "sandbox-2")).toBeNull();

  await transition(db.pool, { runId, to: "FAILED" });
  expect(await saveSandboxId(db.pool, runId, "w1", "sandbox-3")).toBeNull();
  expect(await ownership(db.pool, [runId])).toEqual([
    { id: runId, status: "FAILED", workerId: "w1", sandboxId: "sandbox-1" },
  ]);
});

it("releaseLeases expires leases now", async () => {
  const first = await seedClaimedRun("release-owner");
  const second = await seedClaimedRun("release-owner");
  expect(await releaseLeases(db.pool, "w1", [first, second])).toBe(2);

  const { rows } = await db.pool.query(
    "SELECT lease_expires_at <= now() AS expired FROM runs WHERE id = ANY($1::uuid[])",
    [[first, second]],
  );
  expect(rows).toEqual([{ expired: true }, { expired: true }]);
});

it("findOverdue reports deadline, stalled and provision timeouts", async () => {
  const deadline = await seedClaimedRun("watchdog-owner");
  const stalled = await seedClaimedRun("watchdog-owner");
  const provisionTimeout = await seedClaimedRun("watchdog-owner");
  await seedClaimedRun("watchdog-other-owner");
  const otherWorker = await seedClaimedRun("watchdog-other-owner", "w2");

  await db.pool.query(
    "UPDATE runs SET deadline_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])",
    [[deadline, otherWorker]],
  );
  await transition(db.pool, { runId: stalled, to: "RUNNING" });
  await db.pool.query("UPDATE runs SET last_event_at = now() - interval '11 minutes' WHERE id = $1", [
    stalled,
  ]);
  await db.pool.query(
    "UPDATE runs SET started_at = now() - interval '3 minutes' WHERE id = ANY($1::uuid[])",
    [[deadline, provisionTimeout]],
  );

  const overdue = await findOverdue(db.pool, "w1", { stallMinutes: 10, provisionMinutes: 2 });
  expect(overdue).toHaveLength(3);
  expect(overdue).toEqual(
    expect.arrayContaining([
      { id: deadline, status: "PROVISIONING", sandboxId: null, reason: "deadline" },
      { id: stalled, status: "RUNNING", sandboxId: null, reason: "stalled" },
      { id: provisionTimeout, status: "PROVISIONING", sandboxId: null, reason: "provision_timeout" },
    ]),
  );
});

it("failStalled re-checks the stall in the same update", async () => {
  const resumed = await seedClaimedRun(crypto.randomUUID());
  const stalled = await seedClaimedRun(crypto.randomUUID());
  for (const runId of [resumed, stalled]) await transition(db.pool, { runId, to: "RUNNING" });
  await db.pool.query("UPDATE runs SET last_event_at = now() - interval '11 minutes' WHERE id = $1", [
    stalled,
  ]);
  // findOverdue saw it stalled, but an event arrived before the watchdog acted.
  await db.pool.query("UPDATE runs SET last_event_at = now() WHERE id = $1", [resumed]);

  expect(await failStalled(db.pool, resumed, "w1", 10)).toBeNull();
  expect(await failStalled(db.pool, stalled, "w1", 10)).toMatchObject({
    status: "FAILED",
    errorCode: "stalled",
  });
  expect(await failStalled(db.pool, stalled, "w2", 10)).toBeNull();
});

it("stillLeased is true only for the owner of an unexpired lease", async () => {
  const runId = await seedClaimedRun(crypto.randomUUID());
  const { stillLeased } = await import("./leases.ts");
  expect(await stillLeased(db.pool, runId, "w1")).toBe(true);
  expect(await stillLeased(db.pool, runId, "w2")).toBe(false);
  await db.pool.query("UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
    runId,
  ]);
  expect(await stillLeased(db.pool, runId, "w1")).toBe(false);
});

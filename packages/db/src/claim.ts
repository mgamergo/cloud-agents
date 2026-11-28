import { type Pool, withTx } from "./pool.ts";
import { RUN_COLUMNS, type RunRow } from "./runs.ts";

/** Worker identity, lease timing, and per-owner queue limits for a claim. */
export type ClaimOptions = {
  workerId: string;
  leaseSeconds: number;
  deadlineMinutes: number;
  perOwnerLimit: number;
  deferSeconds: number;
};

/** Outcome of attempting to claim one queued run. */
export type ClaimResult =
  | { kind: "claimed"; run: RunRow }
  | { kind: "deferred"; runId: string }
  | { kind: "empty" };

/**
 * Claims the oldest available queued run, skipping rows already locked by another replica.
 * A transaction-scoped advisory lock serializes claims for the same owner so they share one limit.
 * Times written after that lock use clock_timestamp(), not now(): now() is frozen at transaction start, so
 * time spent waiting for the lock would silently shorten the new lease. Both are the database's clock.
 */
export async function claimNext(pool: Pool, opts: ClaimOptions): Promise<ClaimResult> {
  return withTx(pool, async (tx) => {
    const { rows: candidates } = await tx.query<{ id: string; ownerId: string }>(
      `SELECT r.id, t.owner_id AS "ownerId"
         FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE r.status = 'QUEUED' AND r.available_at <= now()
        ORDER BY r.available_at
        LIMIT 1
          FOR UPDATE OF r SKIP LOCKED`,
    );
    const candidate = candidates[0];
    if (!candidate) return { kind: "empty" };

    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [candidate.ownerId]);
    const { rows: counts } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE t.owner_id = $1 AND r.status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')`,
      [candidate.ownerId],
    );
    const count = counts[0];
    if (!count) throw new Error("Active run count returned no row");

    if (count.n >= opts.perOwnerLimit) {
      await tx.query("UPDATE runs SET available_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1", [
        candidate.id,
        opts.deferSeconds,
      ]);
      return { kind: "deferred", runId: candidate.id };
    }

    const { rows } = await tx.query<RunRow>(
      `UPDATE runs r
          SET status = 'PROVISIONING', worker_id = $2,
              lease_expires_at = clock_timestamp() + make_interval(secs => $3),
              started_at = clock_timestamp(),
              deadline_at = clock_timestamp() + make_interval(mins => $4)
        WHERE r.id = $1 AND r.status = 'QUEUED'
      RETURNING ${RUN_COLUMNS}`,
      [candidate.id, opts.workerId, opts.leaseSeconds, opts.deadlineMinutes],
    );
    const run = rows[0];
    return run ? { kind: "claimed", run } : { kind: "empty" };
  });
}

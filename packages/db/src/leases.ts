import type { RunStatus } from "@ca/contracts";
import type { Queryable } from "./pool.ts";

/** Active run state returned by a lease renewal. */
export type LeaseState = { id: string; status: RunStatus; sandboxId: string | null };

/** Extends leases for active runs still owned by this worker and returns those runs. */
export async function renewLeases(
  q: Queryable,
  workerId: string,
  runIds: string[],
  leaseSeconds: number,
): Promise<LeaseState[]> {
  if (runIds.length === 0) return [];
  const { rows } = await q.query<LeaseState>(
    `UPDATE runs SET lease_expires_at = clock_timestamp() + make_interval(secs => $3)
      WHERE id = ANY($2::uuid[]) AND worker_id = $1
        AND status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')
        AND lease_expires_at > clock_timestamp()
     RETURNING id, status, sandbox_id AS "sandboxId"`,
    [workerId, runIds, leaseSeconds],
  );
  return rows;
}

/** Current worker, status, and sandbox for a run. */
export type OwnershipState = {
  id: string;
  status: RunStatus;
  workerId: string | null;
  sandboxId: string | null;
};

/** Reads run ownership so a worker can distinguish a lost lease from a finished run. */
export async function ownership(q: Queryable, runIds: string[]): Promise<OwnershipState[]> {
  if (runIds.length === 0) return [];
  const { rows } = await q.query<OwnershipState>(
    `SELECT id, status, worker_id AS "workerId", sandbox_id AS "sandboxId"
       FROM runs WHERE id = ANY($1::uuid[])`,
    [runIds],
  );
  return rows;
}

/** Records a sandbox for an active run still owned by this worker and returns its status. */
export async function saveSandboxId(
  q: Queryable,
  runId: string,
  workerId: string,
  sandboxId: string,
): Promise<RunStatus | null> {
  const { rows } = await q.query<{ status: RunStatus }>(
    `UPDATE runs SET sandbox_id = $3
      WHERE id = $1 AND worker_id = $2 AND lease_expires_at > clock_timestamp() AND status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')
     RETURNING status`,
    [runId, workerId, sandboxId],
  );
  return rows[0]?.status ?? null;
}

/** Expires this worker's active leases so another replica can adopt the runs at its next reap. */
export async function releaseLeases(q: Queryable, workerId: string, runIds: string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  const { rowCount } = await q.query(
    `UPDATE runs SET lease_expires_at = clock_timestamp()
      WHERE id = ANY($2::uuid[]) AND worker_id = $1 AND lease_expires_at > clock_timestamp()
        AND status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')`,
    [workerId, runIds],
  );
  return rowCount ?? 0;
}

/**
 * Whether this worker still holds a valid lease on the run, judged by the database clock. Checked right
 * before side effects such as creating a sandbox: a claim reply can arrive after its lease already expired.
 */
export async function stillLeased(
  q: Queryable,
  runId: string,
  workerId: string,
  finalizingMinutes?: number,
): Promise<boolean> {
  const { rows } = await q.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM runs WHERE id = $1 AND worker_id = $2
       AND status IN ('PROVISIONING','RUNNING','FINALIZING','CANCELLING')
       AND lease_expires_at > clock_timestamp()
       AND ($3::int IS NULL OR finalizing_started_at > clock_timestamp() - make_interval(mins => $3))) AS ok`,
    [runId, workerId, finalizingMinutes ?? null],
  );
  return rows[0]?.ok ?? false;
}

/** Takes over one expired lease using the same row lock as the queue. */
export async function adoptExpired(
  q: Queryable,
  workerId: string,
  leaseSeconds: number,
  trackedRunIds: string[],
  statuses: readonly RunStatus[],
): Promise<LeaseState | null> {
  const { rows } = await q.query<LeaseState>(
    `WITH candidate AS (
       SELECT id FROM runs WHERE status = ANY($4::run_status[])
         AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
         AND id <> ALL($3::uuid[])
        ORDER BY lease_expires_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE runs SET worker_id = $1, lease_expires_at = clock_timestamp() + make_interval(secs => $2)
      FROM candidate WHERE runs.id = candidate.id
     RETURNING runs.id, runs.status, runs.sandbox_id AS "sandboxId"`,
    [workerId, leaseSeconds, trackedRunIds, statuses],
  );
  return rows[0] ?? null;
}

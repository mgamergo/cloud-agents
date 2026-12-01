import type { RunStatus } from "@ca/contracts";
import type { Queryable } from "./pool.ts";
import { RUN_COLUMNS, type RunRow } from "./runs.ts";

/** Condition that made a run overdue. */
export type OverdueReason = "deadline" | "stalled" | "provision_timeout" | "finalize_deadline";

/** Status and sandbox of an overdue run, with the reason it matched. */
export type OverdueRun = { id: string; status: RunStatus; sandboxId: string | null; reason: OverdueReason };

/** Time limits for stalled and provisioning runs. */
export type WatchdogOptions = { stallMinutes: number; provisionMinutes: number; finalizingMinutes?: number };

/** Finds owned runs past their deadline, silent too long, or stuck provisioning. Deadline wins ties. */
export async function findOverdue(
  q: Queryable,
  workerId: string,
  opts: WatchdogOptions,
): Promise<OverdueRun[]> {
  const { rows } = await q.query<OverdueRun>(
    `SELECT id, status, sandbox_id AS "sandboxId",
            CASE WHEN status = 'FINALIZING' THEN 'finalize_deadline'
                 WHEN deadline_at < now() THEN 'deadline'
                 WHEN status = 'PROVISIONING' AND started_at < now() - make_interval(mins => $3) THEN 'provision_timeout'
                 ELSE 'stalled' END AS reason
       FROM runs
      WHERE worker_id = $1 AND lease_expires_at > clock_timestamp() AND (
            (status = 'FINALIZING' AND finalizing_started_at <= clock_timestamp() - make_interval(mins => $4))
         OR (status IN ('PROVISIONING','RUNNING') AND (
            deadline_at < now()
         OR (status = 'PROVISIONING' AND started_at < now() - make_interval(mins => $3))
         OR (status = 'RUNNING' AND COALESCE(last_event_at, started_at) < now() - make_interval(mins => $2)))))`,
    [workerId, opts.stallMinutes, opts.provisionMinutes, opts.finalizingMinutes ?? 5],
  );
  return rows;
}

/**
 * Fails a stalled run, re-checking the stall in the same UPDATE: a progress write can land after
 * findOverdue read the row, and a run that resumed must not be failed. Fenced on worker_id. Stalls are not
 * retried (a retry would likely stall the same way), so no retry run is inserted.
 */
export async function failStalled(
  q: Queryable,
  runId: string,
  workerId: string,
  stallMinutes: number,
): Promise<RunRow | null> {
  const { rows } = await q.query<RunRow>(
    `UPDATE runs r SET status = 'FAILED', error_code = 'stalled',
            error_message = 'no events for ' || $3 || ' minutes', finished_at = now(), lease_expires_at = NULL
      WHERE r.id = $1 AND r.worker_id = $2 AND r.status = 'RUNNING'
        AND r.lease_expires_at > clock_timestamp()
        AND COALESCE(r.last_event_at, r.started_at) < now() - make_interval(mins => $3)
      RETURNING ${RUN_COLUMNS}`,
    [runId, workerId, stallMinutes],
  );
  return rows[0] ?? null;
}

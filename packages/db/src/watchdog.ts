import type { RunStatus } from "@ca/contracts";
import type { Queryable } from "./pool.ts";

/** Condition that made a run overdue. */
export type OverdueReason = "deadline" | "stalled" | "provision_timeout";

/** Status and sandbox of an overdue run, with the reason it matched. */
export type OverdueRun = { id: string; status: RunStatus; sandboxId: string | null; reason: OverdueReason };

/** Time limits for stalled and provisioning runs. */
export type WatchdogOptions = { stallMinutes: number; provisionMinutes: number };

/** Finds owned runs past their deadline, silent too long, or stuck provisioning. Deadline wins ties. */
export async function findOverdue(
  q: Queryable,
  workerId: string,
  opts: WatchdogOptions,
): Promise<OverdueRun[]> {
  const { rows } = await q.query<OverdueRun>(
    `SELECT id, status, sandbox_id AS "sandboxId",
            CASE WHEN deadline_at < now() THEN 'deadline'
                 WHEN status = 'PROVISIONING' AND started_at < now() - make_interval(mins => $3) THEN 'provision_timeout'
                 ELSE 'stalled' END AS reason
       FROM runs
      WHERE worker_id = $1 AND status IN ('PROVISIONING','RUNNING') AND (
            deadline_at < now()
         OR (status = 'PROVISIONING' AND started_at < now() - make_interval(mins => $3))
         OR (status = 'RUNNING' AND COALESCE(last_event_at, started_at) < now() - make_interval(mins => $2)))`,
    [workerId, opts.stallMinutes, opts.provisionMinutes],
  );
  return rows;
}

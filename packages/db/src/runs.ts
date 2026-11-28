import { type ErrorCode, type RunStatus, sourcesOf } from "@ca/contracts";
import type { Queryable } from "./pool.ts";

export type RunRow = {
  id: string;
  taskId: string;
  attempt: number;
  status: RunStatus;
  availableAt: Date;
  workerId: string | null;
  leaseExpiresAt: Date | null;
  sandboxId: string | null;
  baseSha: string | null;
  deadlineAt: Date | null;
  maxTurns: number;
  tokenBudget: number;
  traceParent: string | null;
  lastEventSeq: number;
  lastEventAt: Date | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  summary: string | null;
  changedFiles: string[] | null;
  diffObjectKey: string | null;
  transcriptObjectKey: string | null;
  resultBranch: string | null;
  prUrl: string | null;
  errorCode: ErrorCode | null;
  errorMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  updatedAt: Date;
};

/** Selects every runs column under its camelCase name, so rows map onto RunRow directly. */
export const RUN_COLUMNS = `
  r.id, r.task_id AS "taskId", r.attempt, r.status, r.available_at AS "availableAt",
  r.worker_id AS "workerId", r.lease_expires_at AS "leaseExpiresAt", r.sandbox_id AS "sandboxId",
  r.base_sha AS "baseSha", r.deadline_at AS "deadlineAt", r.max_turns AS "maxTurns",
  r.token_budget AS "tokenBudget", r.trace_parent AS "traceParent", r.last_event_seq AS "lastEventSeq",
  r.last_event_at AS "lastEventAt", r.input_tokens AS "inputTokens", r.output_tokens AS "outputTokens",
  r.cache_read_tokens AS "cacheReadTokens", r.cache_write_tokens AS "cacheWriteTokens", r.summary,
  r.changed_files AS "changedFiles", r.diff_object_key AS "diffObjectKey",
  r.transcript_object_key AS "transcriptObjectKey", r.result_branch AS "resultBranch", r.pr_url AS "prUrl",
  r.error_code AS "errorCode", r.error_message AS "errorMessage", r.created_at AS "createdAt",
  r.started_at AS "startedAt", r.finished_at AS "finishedAt", r.updated_at AS "updatedAt"`;

/** Columns a transition may also set. A fixed list, because the names are interpolated into SQL. */
const SETTABLE = {
  workerId: "worker_id",
  leaseExpiresAt: "lease_expires_at",
  sandboxId: "sandbox_id",
  baseSha: "base_sha",
  summary: "summary",
  changedFiles: "changed_files",
  diffObjectKey: "diff_object_key",
  transcriptObjectKey: "transcript_object_key",
  resultBranch: "result_branch",
  prUrl: "pr_url",
  errorCode: "error_code",
  errorMessage: "error_message",
} as const satisfies Partial<Record<keyof RunRow, string>>;

export type TransitionSet = { [K in keyof typeof SETTABLE]?: RunRow[K] };

const TERMINAL_TARGETS: ReadonlySet<RunStatus> = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"]);

export type TransitionArgs = {
  runId: string;
  to: RunStatus;
  /** Statuses the run may be in. Defaults to every legal source of `to` (see TRANSITIONS). */
  from?: readonly RunStatus[];
  /** Fencing token. When set, the update only succeeds if this worker still owns the run. */
  workerId?: string;
  set?: TransitionSet;
};

/**
 * The one way to change a run's status: a compare-and-set. It names the states it may leave and, for
 * owners, the worker that must still hold the lease. Returns the updated row, or null when another
 * writer moved the run first. Null is a normal outcome that callers must handle, not an error.
 */
export async function transition(q: Queryable, args: TransitionArgs): Promise<RunRow | null> {
  const from = args.from ?? sourcesOf(args.to);
  const params: unknown[] = [args.runId, args.to, from];
  const sets = ["status = $2"];
  for (const [key, value] of Object.entries(args.set ?? {})) {
    const col = SETTABLE[key as keyof typeof SETTABLE];
    if (!col) throw new Error(`column ${key} cannot be set by a transition`);
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  }
  // A terminal run has no lease. worker_id is kept, as a record of who finished it.
  if (TERMINAL_TARGETS.has(args.to)) sets.push("finished_at = now()", "lease_expires_at = NULL");
  let fence = "";
  if (args.workerId !== undefined) {
    params.push(args.workerId);
    fence = ` AND r.worker_id = $${params.length}`;
  }
  const { rows } = await q.query<RunRow>(
    `UPDATE runs r SET ${sets.join(", ")}
      WHERE r.id = $1 AND r.status = ANY($3::run_status[])${fence}
      RETURNING ${RUN_COLUMNS}`,
    params,
  );
  return rows[0] ?? null;
}

export async function getRun(q: Queryable, runId: string): Promise<RunRow | null> {
  const { rows } = await q.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM runs r WHERE r.id = $1`, [runId]);
  return rows[0] ?? null;
}

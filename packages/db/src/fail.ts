import { type ErrorCode, isRetryable, MAX_ATTEMPTS, type RunStatus } from "@ca/contracts";
import { v7 as uuidv7 } from "uuid";
import { type Pool, withTx } from "./pool.ts";
import { type RunRow, transition } from "./runs.ts";

export type FailArgs = {
  runId: string;
  code: ErrorCode;
  message: string;
  to?: "FAILED" | "TIMED_OUT";
  from?: RunStatus[];
  workerId?: string;
  requireLiveLease?: boolean;
};

export type FailResult = { run: RunRow | null; retryRunId: string | null };

/** Fails a run and, for a retryable cause, queues the next attempt in the same transaction. */
export async function failRun(pool: Pool, args: FailArgs): Promise<FailResult> {
  return withTx(pool, async (tx) => {
    const run = await transition(tx, {
      runId: args.runId,
      to: args.to ?? "FAILED",
      ...(args.from ? { from: args.from } : {}),
      ...(args.workerId !== undefined ? { workerId: args.workerId } : {}),
      ...(args.requireLiveLease ? { requireLiveLease: true } : {}),
      set: { errorCode: args.code, errorMessage: args.message.slice(0, 2000) },
    });
    if (!run) return { run: null, retryRunId: null };
    let retryRunId: string | null = null;
    if (isRetryable(args.code)) {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO runs (id, task_id, attempt, available_at, max_turns, token_budget)
         SELECT $2, task_id, attempt + 1,
                now() + make_interval(secs => 30 * power(2, attempt - 1) + random() * 10),
                max_turns, token_budget
           FROM runs WHERE id = $1 AND attempt < $3
         ON CONFLICT (task_id, attempt) DO NOTHING
         RETURNING id`,
        [args.runId, uuidv7(), MAX_ATTEMPTS],
      );
      retryRunId = rows[0]?.id ?? null;
    }
    return { run, retryRunId };
  });
}

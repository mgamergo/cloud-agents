import { randomBytes } from "node:crypto";
import { type ErrorCode, isRetryable, MAX_ATTEMPTS, type RunStatus } from "@ca/contracts";
import { v7 as uuidv7 } from "uuid";
import { type Pool, withTx } from "./pool.ts";
import { getRun, type RunRow, transition } from "./runs.ts";

export type FailArgs = {
  runId: string;
  code: ErrorCode;
  message: string;
  to?: "FAILED" | "TIMED_OUT";
  from?: RunStatus[];
  workerId?: string;
  requireLiveLease?: boolean;
  withinFinalizingMinutes?: number;
};

export function newTraceParent(): string {
  let traceId = "";
  let spanId = "";
  do {
    traceId = randomBytes(16).toString("hex");
  } while (/^0+$/.test(traceId));
  do {
    spanId = randomBytes(8).toString("hex");
  } while (/^0+$/.test(spanId));
  return `00-${traceId}-${spanId}-01`;
}

export function retryDelaySeconds(attempt: number, jitter = Math.random()): number {
  return Math.min(120, 30 * 2 ** (attempt - 1) + 10 * jitter);
}

export type FailResult = { run: RunRow | null; retryRunId: string | null };

/** Fails a run and, for a retryable cause, queues the next attempt in the same transaction. */
export async function failRun(pool: Pool, args: FailArgs): Promise<FailResult> {
  return withTx(pool, async (tx) => {
    const retryable = isRetryable(args.code);
    const current = retryable ? await getRun(tx, args.runId) : null;
    const exhausted = current !== null && current.attempt >= MAX_ATTEMPTS;
    const message = exhausted
      ? `Automatic retries exhausted after attempt ${current.attempt} (${args.code}): ${args.message}`
      : args.message;
    const run = await transition(tx, {
      runId: args.runId,
      to: args.to ?? "FAILED",
      ...(args.from ? { from: args.from } : {}),
      ...(args.workerId !== undefined ? { workerId: args.workerId } : {}),
      ...(args.requireLiveLease ? { requireLiveLease: true } : {}),
      ...(args.withinFinalizingMinutes !== undefined
        ? { withinFinalizingMinutes: args.withinFinalizingMinutes }
        : {}),
      set: { errorCode: exhausted ? "retry_exhausted" : args.code, errorMessage: message.slice(0, 2000) },
    });
    if (!run) return { run: null, retryRunId: null };
    let retryRunId: string | null = null;
    if (retryable && !exhausted) {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO runs (id, task_id, attempt, available_at, max_turns, token_budget, model, trace_parent)
         SELECT $2, task_id, attempt + 1,
                clock_timestamp() + make_interval(secs => $3),
                max_turns, token_budget, model, $4
           FROM runs WHERE id = $1
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [args.runId, uuidv7(), retryDelaySeconds(run.attempt), newTraceParent()],
      );
      retryRunId = rows[0]?.id ?? null;
    }
    return { run, retryRunId };
  });
}

import type { IncomingHttpHeaders } from "node:http";
import type { RunStatus } from "@ca/contracts";
import type { Pool } from "@ca/db";
import { extractToken, RunTokenError, verifyRunToken } from "@ca/server-kit";

/** Run state used to authorize access to the model and the repository. */
export type RunContext = {
  runId: string;
  status: RunStatus;
  repo: string;
  tokenBudget: number;
  usedTokens: number;
  traceParent: string | null;
  model: string | null;
};

/** Verifies the run token and loads the run with its repository. Null for a bad token or a missing run. */
export async function authorizeRun(
  pool: Pool,
  secret: string,
  headers: IncomingHttpHeaders,
  onVerified?: (runId: string) => void,
): Promise<RunContext | null> {
  let runId: string;
  try {
    ({ runId } = await verifyRunToken(secret, extractToken(headers)));
  } catch (err) {
    if (err instanceof RunTokenError) return null;
    throw err;
  }
  onVerified?.(runId);
  const { rows } = await pool.query<RunContext>(
    `SELECT r.id AS "runId", r.status, t.repo_full_name AS repo,
            r.token_budget AS "tokenBudget", (r.input_tokens + r.output_tokens) AS "usedTokens",
            r.trace_parent AS "traceParent", r.model
       FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1`,
    [runId],
  );
  return rows[0] ?? null;
}

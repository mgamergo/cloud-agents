import type { RunSpec } from "@ca/contracts";
import type { Queryable } from "./pool.ts";
import { RUN_COLUMNS, type RunRow } from "./runs.ts";

export type RunWithSpec = { run: RunRow; spec: RunSpec; installationId: string; ownerId: string };

/** Loads a run with its task and builds the spec the sandbox receives in welcome. */
export async function loadRunWithSpec(q: Queryable, runId: string): Promise<RunWithSpec | null> {
  const { rows } = await q.query<
    RunRow & Pick<RunSpec, "repo" | "baseBranch" | "prompt"> & { installationId: string; ownerId: string }
  >(
    `SELECT ${RUN_COLUMNS}, t.repo_full_name AS "repo", t.base_branch AS "baseBranch", t.prompt, t.owner_id AS "ownerId", t.installation_id::text AS "installationId"
       FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1`,
    [runId],
  );
  const row = rows[0];
  if (!row) return null;
  const { repo, baseBranch, prompt, installationId, ownerId, ...run } = row;
  const spec: RunSpec = {
    runId: run.id,
    taskId: run.taskId,
    attempt: run.attempt,
    repo,
    baseBranch,
    prompt,
    model: run.model,
    maxTurns: run.maxTurns,
    deadlineAt: (run.deadlineAt ?? new Date(Date.now() + 60 * 60_000)).toISOString(),
  };
  return { run, spec, installationId, ownerId };
}

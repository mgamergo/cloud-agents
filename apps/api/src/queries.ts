import {
  type CancelResult,
  type CreateTaskBody,
  type CreateTaskResult,
  isTerminal,
  type RetryResult,
  type RunEvent,
  type RunEventPage,
  type TaskDetailView,
  type TaskList,
} from "@ca/contracts";
import {
  hasDevRepoAccess,
  hasRepoGrant,
  type Pool,
  type Queryable,
  RUN_COLUMNS,
  type RunRow,
  transition,
  withTx,
} from "@ca/db";
import { createRunTraceParent } from "@ca/server-kit";
import { v7 as uuidv7 } from "uuid";
import { type TaskRow, toTaskDetailView, toTaskView } from "./views.ts";

const TASK_COLUMNS = `t.id AS "taskViewId", t.repo_full_name AS repo, t.base_branch AS "baseBranch",
  t.prompt, t.created_at AS "taskCreatedAt"`;

type CreateTaskArgs = CreateTaskBody & {
  ownerId: string;
  installationId: number;
  idempotencyKey: string;
  defaultModel: string;
};
type MutationResult<T> = ({ kind: "ok" } & T) | { kind: "not_found" } | { kind: "conflict"; message: string };
class RetryConflict extends Error {}

type PersistedEvent = Extract<RunEvent, { ephemeral: false }>;
type EventRow = {
  [Type in PersistedEvent["type"]]: Pick<Extract<PersistedEvent, { type: Type }>, "seq" | "type" | "payload">;
}[PersistedEvent["type"]] & { createdAt: Date };

function compareRuns(a: RunRow, b: RunRow): number {
  return a.attempt - b.attempt || a.id.localeCompare(b.id);
}

function byTask(runs: RunRow[]): Map<string, RunRow[]> {
  const grouped = new Map<string, RunRow[]>();
  for (const run of runs) {
    const list = grouped.get(run.taskId) ?? [];
    list.push(run);
    grouped.set(run.taskId, list);
  }
  for (const list of grouped.values()) list.sort(compareRuns);
  return grouped;
}

/** Creates a task and its first attempt for each selected model atomically, or returns the originals on replay. */
export async function createTask(
  pool: Pool,
  args: CreateTaskArgs,
  enableDevLogin: boolean,
): Promise<CreateTaskResult | null> {
  return withTx(pool, async (tx) => {
    const { ownerId, repo, installationId, baseBranch, prompt, idempotencyKey } = args;
    if (!hasDevRepoAccess(ownerId, enableDevLogin) && !(await hasRepoGrant(tx, args, true))) return null;
    const taskId = uuidv7();
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO tasks (id, owner_id, repo_full_name, installation_id, base_branch, prompt, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (owner_id, idempotency_key) DO NOTHING RETURNING id`,
      [taskId, ownerId, repo, installationId, baseBranch, prompt, idempotencyKey],
    );
    if (!rows[0]) {
      const { rows: existing } = await tx.query<{ taskId: string; runId: string }>(
        `SELECT t.id AS "taskId", r.id AS "runId"
           FROM tasks t JOIN runs r ON r.task_id = t.id AND r.created_with_task
          WHERE t.owner_id = $1 AND t.idempotency_key = $2
          ORDER BY r.id`,
        [ownerId, idempotencyKey],
      );
      if (!existing[0]) throw new Error("idempotent task is missing its first attempt");
      const runIds = existing.map(({ runId }) => runId);
      const runId = runIds[0];
      if (!runId) throw new Error("idempotent task is missing its first attempt");
      return { taskId: existing[0].taskId, runId, runIds, replay: true };
    }

    const models: string[] = args.models ?? [args.defaultModel];
    const runIds: string[] = [];
    for (const model of models) {
      const runId = uuidv7();
      const { traceParent } = createRunTraceParent({
        "ca.task_id": taskId,
        "ca.run_id": runId,
        "ca.repo": repo,
        "ca.model": model,
      });
      const inserted = await tx.query(
        `INSERT INTO runs (id, task_id, model, created_with_task, trace_parent)
         SELECT $1, t.id, $4, true, $5 FROM tasks t WHERE t.id = $2 AND t.owner_id = $3`,
        [runId, taskId, ownerId, model, traceParent],
      );
      if (inserted.rowCount !== 1) throw new Error("new task is missing its owner");
      runIds.push(runId);
    }
    const runId = runIds[0];
    if (!runId) throw new Error("new task has no runs");
    return { taskId, runId, runIds, replay: false };
  });
}

/** Lists an owner's tasks newest first, with all runs so parallel tasks can render every lane. */
export async function listTasks(
  pool: Pool,
  ownerId: string,
  cursor: string | null,
  limit: number,
  defaultModel?: string,
): Promise<TaskList> {
  const { rows: tasks } = await pool.query<TaskRow>(
    `SELECT ${TASK_COLUMNS}
       FROM tasks t
      WHERE t.owner_id = $1 AND ($2::uuid IS NULL OR t.id < $2)
      ORDER BY t.id DESC LIMIT $3`,
    [ownerId, cursor, limit + 1],
  );
  const pageTasks = tasks.slice(0, limit);
  if (pageTasks.length === 0) return { items: [], nextCursor: null };
  const { rows: runRows } = await pool.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs r WHERE r.task_id = ANY($1::uuid[])`,
    [pageTasks.map(({ taskViewId }) => taskViewId)],
  );
  const grouped = byTask(runRows);
  const items = pageTasks.map((task) => {
    const runs = grouped.get(task.taskViewId) ?? [];
    return toTaskView(task, runs, defaultModel);
  });
  return { items, nextCursor: tasks.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/** Returns an owned task and all its attempts in order. */
export async function getTask(
  pool: Pool,
  ownerId: string,
  taskId: string,
  defaultModel?: string,
): Promise<TaskDetailView | null> {
  const { rows: tasks } = await pool.query<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.owner_id = $1 AND t.id = $2`,
    [ownerId, taskId],
  );
  const task = tasks[0];
  if (!task) return null;
  const { rows: runs } = await pool.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs r JOIN tasks t ON t.id = r.task_id
      WHERE t.owner_id = $1 AND t.id = $2`,
    [ownerId, taskId],
  );
  return toTaskDetailView(task, runs.sort(compareRuns), defaultModel);
}

/** Returns a run only when its task belongs to the requester. */
export async function getOwnedRun(pool: Pool, ownerId: string, runId: string): Promise<RunRow | null> {
  const { rows } = await pool.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs r JOIN tasks t ON t.id = r.task_id
      WHERE t.owner_id = $1 AND r.id = $2`,
    [ownerId, runId],
  );
  return rows[0] ?? null;
}

type LatestRunRow = Pick<RunRow, "attempt" | "status" | "maxTurns" | "tokenBudget" | "model"> & {
  repo: string;
  installationId: string;
};

function latestByModel(rows: LatestRunRow[]): LatestRunRow[] {
  const latest = new Map<string, LatestRunRow>();
  for (const row of rows) {
    const key = row.model ?? "";
    const current = latest.get(key);
    if (!current || row.attempt > current.attempt) latest.set(key, row);
  }
  return [...latest.values()];
}

async function insertRetry(
  tx: Queryable,
  args: { taskId: string; ownerId: string; latest: LatestRunRow },
): Promise<string | null> {
  const runId = uuidv7();
  const { traceParent } = createRunTraceParent({
    "ca.task_id": args.taskId,
    "ca.run_id": runId,
    "ca.attempt": args.latest.attempt + 1,
  });
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO runs (id, task_id, attempt, max_turns, token_budget, model, trace_parent)
     SELECT $1, t.id, $3 + 1, $4, $5, $6, $8 FROM tasks t WHERE t.id = $2 AND t.owner_id = $7
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      runId,
      args.taskId,
      args.latest.attempt,
      args.latest.maxTurns,
      args.latest.tokenBudget,
      args.latest.model,
      args.ownerId,
      traceParent,
    ],
  );
  return rows[0]?.id ?? null;
}

/** Queues the next attempt for every model lineage only when every latest run has finished. */
export async function retryTask(
  pool: Pool,
  ownerId: string,
  taskId: string,
  enableDevLogin: boolean,
): Promise<MutationResult<RetryResult> | { kind: "repo_not_allowed" }> {
  try {
    return await withTx(pool, async (tx) => {
      await tx.query(`SELECT id FROM tasks WHERE owner_id = $1 AND id = $2 FOR UPDATE`, [ownerId, taskId]);
      const { rows } = await tx.query<LatestRunRow>(
        `SELECT r.attempt, r.status, r.max_turns AS "maxTurns", r.token_budget AS "tokenBudget", r.model,
                t.repo_full_name AS repo, t.installation_id::text AS "installationId"
           FROM runs r JOIN tasks t ON t.id = r.task_id
          WHERE t.owner_id = $1 AND t.id = $2 ORDER BY r.attempt, r.id FOR UPDATE OF r`,
        [ownerId, taskId],
      );
      if (!rows[0]) return { kind: "not_found" };
      if (
        !hasDevRepoAccess(ownerId, enableDevLogin) &&
        !(await hasRepoGrant(tx, { ownerId, ...rows[0] }, true))
      ) {
        return { kind: "repo_not_allowed" };
      }
      const latest = latestByModel(rows);
      const active = latest.find((run) => !isTerminal(run.status));
      if (active) return { kind: "conflict", message: `the latest attempt is still ${active.status}` };

      const runIds: string[] = [];
      for (const run of latest) {
        const inserted = await insertRetry(tx, { taskId, ownerId, latest: run });
        if (!inserted) throw new RetryConflict("another retry already queued the next attempt");
        runIds.push(inserted);
      }
      const runId = runIds[0];
      if (!runId) return { kind: "not_found" };
      return { kind: "ok", runId, runIds };
    });
  } catch (err) {
    if (err instanceof RetryConflict) return { kind: "conflict", message: err.message };
    throw err;
  }
}

/** Queues the next attempt of one run, keeping that run's model. */
export async function retryRun(
  pool: Pool,
  ownerId: string,
  runId: string,
  enableDevLogin: boolean,
): Promise<MutationResult<RetryResult> | { kind: "repo_not_allowed" }> {
  return withTx(pool, async (tx) => {
    const { rows } = await tx.query<LatestRunRow & { taskId: string }>(
      `SELECT r.task_id AS "taskId", r.attempt, r.status, r.max_turns AS "maxTurns", r.token_budget AS "tokenBudget", r.model,
              t.repo_full_name AS repo, t.installation_id::text AS "installationId"
         FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE t.owner_id = $1 AND r.id = $2 FOR UPDATE OF r`,
      [ownerId, runId],
    );
    const latest = rows[0];
    if (!latest) return { kind: "not_found" };
    if (
      !hasDevRepoAccess(ownerId, enableDevLogin) &&
      !(await hasRepoGrant(tx, { ownerId, ...latest }, true))
    ) {
      return { kind: "repo_not_allowed" };
    }
    if (!isTerminal(latest.status)) {
      return { kind: "conflict", message: `the latest attempt is still ${latest.status}` };
    }
    const inserted = await insertRetry(tx, { taskId: latest.taskId, ownerId, latest });
    if (!inserted) return { kind: "conflict", message: "another retry already queued the next attempt" };
    return { kind: "ok", runId: inserted, runIds: [inserted] };
  });
}

/** Adds one run for a model the task has not used yet. Used by “try another model”. */
export async function addTaskRun(
  pool: Pool,
  ownerId: string,
  taskId: string,
  model: string,
  defaultModel: string,
  enableDevLogin: boolean,
): Promise<MutationResult<RetryResult> | { kind: "repo_not_allowed" }> {
  return withTx(pool, async (tx) => {
    await tx.query(`SELECT id FROM tasks WHERE owner_id = $1 AND id = $2 FOR UPDATE`, [ownerId, taskId]);
    const { rows } = await tx.query<LatestRunRow>(
      `SELECT r.attempt, r.status, r.max_turns AS "maxTurns", r.token_budget AS "tokenBudget", r.model,
              t.repo_full_name AS repo, t.installation_id::text AS "installationId"
         FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE t.owner_id = $1 AND t.id = $2 ORDER BY r.attempt, r.id FOR UPDATE OF r`,
      [ownerId, taskId],
    );
    const first = rows[0];
    if (!first) return { kind: "not_found" };
    const effectiveModel = (run: LatestRunRow) => run.model ?? defaultModel;
    if (rows.some((run) => effectiveModel(run) === model)) {
      return { kind: "conflict", message: "this task already uses that model" };
    }
    if (new Set(rows.map(effectiveModel)).size >= 4) {
      return { kind: "conflict", message: "a task can use at most four models" };
    }
    if (
      !hasDevRepoAccess(ownerId, enableDevLogin) &&
      !(await hasRepoGrant(tx, { ownerId, ...first }, true))
    ) {
      return { kind: "repo_not_allowed" };
    }
    const inserted = await insertRetry(tx, {
      taskId,
      ownerId,
      latest: { ...first, attempt: 0, model },
    });
    if (!inserted) return { kind: "conflict", message: "another run already uses that model" };
    return { kind: "ok", runId: inserted, runIds: [inserted] };
  });
}

/** Ends a queued run or requests cancellation of a run that may have a sandbox. */
export async function cancelRun(
  pool: Pool,
  ownerId: string,
  runId: string,
): Promise<MutationResult<CancelResult & { transitioned: boolean }>> {
  return withTx(pool, async (tx) => {
    const { rows } = await tx.query<CancelResult>(
      `SELECT r.status FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE r.id = $1 AND t.owner_id = $2 FOR UPDATE OF r`,
      [runId, ownerId],
    );
    const run = rows[0];
    if (!run) return { kind: "not_found" };
    switch (run.status) {
      case "CANCELLED":
      case "CANCELLING":
        return { kind: "ok", status: run.status, transitioned: false };
      case "QUEUED":
      case "PROVISIONING":
      case "RUNNING": {
        const status = run.status === "QUEUED" ? "CANCELLED" : "CANCELLING";
        const updated = await transition(tx, { runId, to: status, from: [run.status] });
        return { kind: "ok", status, transitioned: updated !== null };
      }
      default:
        return { kind: "conflict", message: `run is ${run.status}` };
    }
  });
}

/** Reads the durable event page for an owned run after the requested sequence. */
export async function eventsPage(
  pool: Pool,
  ownerId: string,
  runId: string,
  after: number,
  limit: number,
  before?: number,
): Promise<RunEventPage | null> {
  const run = await getOwnedRun(pool, ownerId, runId);
  if (!run) return null;
  const { rows } = await pool.query<EventRow>(
    `SELECT e.seq, e.type, e.payload, e.created_at AS "createdAt"
       FROM run_events e JOIN runs r ON r.id = e.run_id JOIN tasks t ON t.id = r.task_id
      WHERE e.run_id = $1 AND e.seq > $2 AND t.owner_id = $4
        AND ($5::bigint IS NULL OR e.seq < $5)
      ORDER BY e.seq LIMIT $3`,
    [runId, after, limit, ownerId, before ?? null],
  );
  const items = rows.map(
    ({ createdAt, ...event }): RunEvent => ({
      ...event,
      runId: run.id,
      ts: createdAt.toISOString(),
      ephemeral: false,
    }),
  );
  return { items, nextAfter: rows.length === limit ? (rows.at(-1)?.seq ?? null) : null };
}

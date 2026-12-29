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

type PersistedEvent = Extract<RunEvent, { ephemeral: false }>;
type EventRow = {
  [Type in PersistedEvent["type"]]: Pick<Extract<PersistedEvent, { type: Type }>, "seq" | "type" | "payload">;
}[PersistedEvent["type"]] & { createdAt: Date };

/** Creates a task and its first attempt atomically, or returns the original pair on replay. */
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
      const { rows: existing } = await tx.query<Pick<CreateTaskResult, "taskId" | "runId">>(
        `SELECT t.id AS "taskId", r.id AS "runId"
           FROM tasks t JOIN runs r ON r.task_id = t.id AND r.created_with_task
          WHERE t.owner_id = $1 AND t.idempotency_key = $2
          ORDER BY r.id LIMIT 1`,
        [ownerId, idempotencyKey],
      );
      const original = existing[0];
      if (!original) throw new Error("idempotent task is missing its first attempt");
      return { ...original, replay: true };
    }

    const model = args.model ?? args.defaultModel;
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
    return { taskId, runId, replay: false };
  });
}

/** Lists an owner's tasks newest first, each with its latest attempt. */
export async function listTasks(
  pool: Pool,
  ownerId: string,
  cursor: string | null,
  limit: number,
  defaultModel?: string,
): Promise<TaskList> {
  const { rows } = await pool.query<TaskRow & RunRow>(
    `SELECT ${TASK_COLUMNS}, r.*
       FROM tasks t
       CROSS JOIN LATERAL (
         SELECT ${RUN_COLUMNS} FROM runs r WHERE r.task_id = t.id ORDER BY r.attempt DESC, r.id DESC LIMIT 1
       ) r
      WHERE t.owner_id = $1 AND ($2::uuid IS NULL OR t.id < $2)
      ORDER BY t.id DESC LIMIT $3`,
    [ownerId, cursor, limit + 1],
  );
  const items = rows.slice(0, limit).map((row) => toTaskView(row, defaultModel));
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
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
      WHERE t.owner_id = $1 AND t.id = $2 ORDER BY r.attempt, r.id`,
    [ownerId, taskId],
  );
  return toTaskDetailView(task, runs, defaultModel);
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

/** Queues the next attempt, optionally on another model, once no attempt of the task is active. */
export async function retryTask(
  pool: Pool,
  args: { ownerId: string; taskId: string; model?: string },
  enableDevLogin: boolean,
): Promise<MutationResult<RetryResult> | { kind: "repo_not_allowed" }> {
  const { ownerId, taskId } = args;
  return withTx(pool, async (tx) => {
    // NO KEY UPDATE serializes user retries without blocking the foreign-key check of an automatic retry,
    // which already holds its run row; a full FOR UPDATE here could deadlock with it.
    const { rows: tasks } = await tx.query<{ repo: string; installationId: string }>(
      `SELECT repo_full_name AS repo, installation_id::text AS "installationId"
         FROM tasks WHERE owner_id = $1 AND id = $2 FOR NO KEY UPDATE`,
      [ownerId, taskId],
    );
    const task = tasks[0];
    if (!task) return { kind: "not_found" };
    if (!hasDevRepoAccess(ownerId, enableDevLogin) && !(await hasRepoGrant(tx, { ownerId, ...task }, true))) {
      return { kind: "repo_not_allowed" };
    }

    // Wait for any in-flight failure to commit, then read again: that commit may have queued a retry which
    // the locking statement's snapshot cannot see.
    await tx.query(`SELECT 1 FROM runs WHERE task_id = $1 FOR UPDATE`, [taskId]);
    const { rows: runs } = await tx.query<
      Pick<RunRow, "attempt" | "status" | "maxTurns" | "tokenBudget" | "model">
    >(
      `SELECT attempt, status, max_turns AS "maxTurns", token_budget AS "tokenBudget", model
         FROM runs WHERE task_id = $1 ORDER BY attempt DESC, id DESC`,
      [taskId],
    );
    const latest = runs[0];
    if (!latest) throw new Error("task has no runs");
    const active = runs.find((run) => !isTerminal(run.status));
    if (active) return { kind: "conflict", message: `the latest attempt is still ${active.status}` };

    const runId = uuidv7();
    const attempt = latest.attempt + 1;
    const model = args.model ?? latest.model;
    const { traceParent } = createRunTraceParent({
      "ca.task_id": taskId,
      "ca.run_id": runId,
      "ca.repo": task.repo,
      "ca.attempt": attempt,
      ...(model ? { "ca.model": model } : {}),
    });
    await tx.query(
      `INSERT INTO runs (id, task_id, attempt, max_turns, token_budget, model, trace_parent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [runId, taskId, attempt, latest.maxTurns, latest.tokenBudget, model, traceParent],
    );
    return { kind: "ok", runId };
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

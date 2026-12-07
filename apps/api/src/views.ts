import {
  costUsd,
  DEFAULT_AGENT_MODEL,
  type RunView,
  type TaskDetailView,
  type TaskView,
} from "@ca/contracts";
import type { RunRow } from "@ca/db";
import { parseTraceId } from "@ca/server-kit";

/** Task columns shared by the list and detail views. */
export type TaskRow = {
  taskViewId: string;
  repo: string;
  baseBranch: string;
  prompt: string;
  taskCreatedAt: Date;
};

/** Projects a run row into the public API shape. */
export function toRunView(row: RunRow, defaultModel = DEFAULT_AGENT_MODEL): RunView {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = row;
  const usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  return {
    id: row.id,
    taskId: row.taskId,
    attempt: row.attempt,
    status: row.status,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    baseSha: row.baseSha,
    resultBranch: row.resultBranch,
    prUrl: row.prUrl,
    tokenBudget: row.tokenBudget,
    ...usage,
    costUsd: costUsd(usage, row.model, defaultModel),
    model: row.model,
    lastEventSeq: row.lastEventSeq,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finalizingStartedAt: row.finalizingStartedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    traceId: parseTraceId(row.traceParent),
  };
}

function taskFields(row: TaskRow): Omit<TaskView, "latestRun" | "runs" | "models"> {
  return {
    id: row.taskViewId,
    repo: row.repo,
    baseBranch: row.baseBranch,
    prompt: row.prompt,
    createdAt: row.taskCreatedAt.toISOString(),
  };
}

function compareRuns(a: RunView, b: RunView): number {
  return a.attempt - b.attempt || a.id.localeCompare(b.id);
}

function taskRunFields(rows: RunRow[], defaultModel: string) {
  const runs = rows.map((row) => toRunView(row, defaultModel)).sort(compareRuns);
  const models: (string | null)[] = [];
  for (const run of runs) if (!models.includes(run.model)) models.push(run.model);
  return { runs, models };
}

/** Combines a task and all its runs for the task list. */
export function toTaskView(row: TaskRow, rows: RunRow[], defaultModel = DEFAULT_AGENT_MODEL): TaskView {
  const { runs, models } = taskRunFields(rows, defaultModel);
  const latestRun = runs.at(-1);
  if (!latestRun) throw new Error("task has no runs");
  return { ...taskFields(row), latestRun, runs, models };
}

/** Combines a task and its attempt history for the detail endpoint. */
export function toTaskDetailView(
  row: TaskRow,
  rows: RunRow[],
  defaultModel = DEFAULT_AGENT_MODEL,
): TaskDetailView {
  const { runs, models } = taskRunFields(rows, defaultModel);
  return { ...taskFields(row), runs, models };
}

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

function taskFields(row: TaskRow): Omit<TaskView, "latestRun"> {
  return {
    id: row.taskViewId,
    repo: row.repo,
    baseBranch: row.baseBranch,
    prompt: row.prompt,
    createdAt: row.taskCreatedAt.toISOString(),
  };
}

/** Combines a task and its latest run for the task list. */
export function toTaskView(row: TaskRow & RunRow, defaultModel = DEFAULT_AGENT_MODEL): TaskView {
  return { ...taskFields(row), latestRun: toRunView(row, defaultModel) };
}

/** Combines a task and its attempt history for the detail endpoint. */
export function toTaskDetailView(
  row: TaskRow,
  runs: RunRow[],
  defaultModel = DEFAULT_AGENT_MODEL,
): TaskDetailView {
  return { ...taskFields(row), runs: runs.map((run) => toRunView(run, defaultModel)) };
}

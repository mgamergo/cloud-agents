import { costUsd, type RunView, type TaskDetailView, type TaskView } from "@ca/contracts";
import type { RunRow } from "@ca/db";

/** Task columns shared by the list and detail views. */
export type TaskRow = {
  taskViewId: string;
  repo: string;
  baseBranch: string;
  prompt: string;
  taskCreatedAt: Date;
};

/** Projects a run row into the public API shape. */
export function toRunView(row: RunRow): RunView {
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
    ...usage,
    costUsd: costUsd(usage),
    lastEventSeq: row.lastEventSeq,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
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
export function toTaskView(row: TaskRow & RunRow): TaskView {
  return { ...taskFields(row), latestRun: toRunView(row) };
}

/** Combines a task and its attempt history for the detail endpoint. */
export function toTaskDetailView(row: TaskRow, runs: RunRow[]): TaskDetailView {
  return { ...taskFields(row), runs: runs.map(toRunView) };
}

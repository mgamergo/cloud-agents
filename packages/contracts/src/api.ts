import { z } from "zod";
import { RunEvent } from "./events.ts";
import { ErrorCode, RunStatus } from "./status.ts";

/** `owner/name`, as GitHub writes it. */
export const RepoFullName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "expected owner/name");

/**
 * A git branch name we are willing to pass to git. Stricter than `git check-ref-format`, on purpose: only
 * [A-Za-z0-9._/-], no leading dash, no empty or dot-leading components (so no leading, trailing or double
 * slash), no `..`, no trailing dot, and no component ending in `.lock`.
 */
export const BranchName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, "invalid branch name")
  .refine(
    (b) =>
      !b.startsWith("-") &&
      !b.includes("..") &&
      !b.endsWith(".") &&
      b.split("/").every((c) => c.length > 0 && !c.startsWith(".") && !c.endsWith(".lock")),
    "invalid branch name",
  );

export const CreateTaskBody = z.object({
  repo: RepoFullName,
  baseBranch: BranchName.default("main"),
  prompt: z.string().trim().min(1).max(20_000),
  /** Catalog model id. Omitted means the deployment default. */
  model: z.string().trim().min(1).optional(),
});
export type CreateTaskBody = z.infer<typeof CreateTaskBody>;

export const RunView = z.object({
  id: z.uuid(),
  taskId: z.uuid(),
  attempt: z.number().int(),
  status: RunStatus,
  errorCode: ErrorCode.nullable(),
  errorMessage: z.string().nullable(),
  baseSha: z.string().nullable(),
  resultBranch: z.string().nullable(),
  prUrl: z.string().nullable(),
  tokenBudget: z.number().optional(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number(),
  /** Catalog id for this run, or null for a legacy run on the deployment default. */
  model: z.string().nullable(),
  lastEventSeq: z.number(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finalizingStartedAt: z.string().nullable().optional(),
  finishedAt: z.string().nullable(),
  traceId: z.string().nullable().optional(),
});
export type RunView = z.infer<typeof RunView>;

export const TaskView = z.object({
  id: z.uuid(),
  repo: z.string(),
  baseBranch: z.string(),
  prompt: z.string(),
  createdAt: z.string(),
  latestRun: RunView,
});
export type TaskView = z.infer<typeof TaskView>;

/** A task with every attempt, oldest first. */
export const TaskDetailView = TaskView.omit({ latestRun: true }).extend({ runs: z.array(RunView) });
export type TaskDetailView = z.infer<typeof TaskDetailView>;

export const TaskList = z.object({ items: z.array(TaskView), nextCursor: z.string().nullable() });
export type TaskList = z.infer<typeof TaskList>;

export const CreateTaskResult = z.object({ taskId: z.uuid(), runId: z.uuid(), replay: z.boolean() });
export type CreateTaskResult = z.infer<typeof CreateTaskResult>;

/** Body of an SSE `status` event, on both the per-run and the dashboard streams. */
export const StatusChange = z.object({ runId: z.uuid(), taskId: z.uuid(), status: RunStatus });
export type StatusChange = z.infer<typeof StatusChange>;

export const ApiError = z.object({ error: z.string(), message: z.string() });
export type ApiError = z.infer<typeof ApiError>;

export const Me = z.object({ id: z.string(), name: z.string() });
export type Me = z.infer<typeof Me>;

export const PublicConfig = z.object({
  devLoginEnabled: z.boolean(),
  traceUrlTemplate: z.string().nullable().optional(),
});
export type PublicConfig = z.infer<typeof PublicConfig>;

export const CatalogModel = z.object({
  id: z.string(),
  label: z.string(),
  blurb: z.string(),
  inputPerMTok: z.number(),
  outputPerMTok: z.number(),
  cacheReadPerMTok: z.number(),
  cacheWritePerMTok: z.number(),
  isDefault: z.boolean(),
});
export type CatalogModel = z.infer<typeof CatalogModel>;
export const ModelList = z.object({ items: z.array(CatalogModel), configuredDefault: z.string() });
export type ModelList = z.infer<typeof ModelList>;

export const RepoList = z.object({
  items: z.array(z.object({ fullName: z.string(), defaultBranch: z.string() })),
});
export type RepoList = z.infer<typeof RepoList>;

export const DevLoginBody = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9 ._-]{1,64}$/, "use letters, digits, spaces, dot, dash or underscore"),
});
export type DevLoginBody = z.infer<typeof DevLoginBody>;

/** A page of persisted transcript events, oldest first. `nextAfter` is null on the last page. */
export const RunEventPage = z.object({ items: z.array(RunEvent), nextAfter: z.number().nullable() });
export type RunEventPage = z.infer<typeof RunEventPage>;

export const CancelResult = z.object({ status: RunStatus });
export type CancelResult = z.infer<typeof CancelResult>;

export const RetryTaskBody = z.object({
  /** Catalog model id for the next attempt. Omitted keeps the previous attempt's model. */
  model: z.string().trim().min(1).optional(),
});
export type RetryTaskBody = z.infer<typeof RetryTaskBody>;

export const RetryResult = z.object({ runId: z.uuid() });
export type RetryResult = z.infer<typeof RetryResult>;

/**
 * Server-sent events. Per run (`GET /v1/runs/:id/stream`): `run-event` (id: seq, data: RunEvent), `status`
 * (data: StatusChange), `end` (data: {}; the run is terminal and the stream is drained). Dashboard
 * (`GET /v1/stream/runs`): `status` (data: StatusChange), a snapshot of active runs first, then changes,
 * and `dashboard-resync` (data: {}; refetch tasks after the status listener reconnects).
 */
export const SSE_EVENTS = {
  runEvent: "run-event",
  status: "status",
  end: "end",
  dashboardResync: "dashboard-resync",
} as const;

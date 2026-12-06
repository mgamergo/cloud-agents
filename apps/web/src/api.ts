import {
  ApiError,
  CancelResult,
  CreateTaskBody,
  CreateTaskResult,
  DevLoginBody,
  Me,
  ModelList,
  PublicConfig,
  RepoList,
  RetryResult,
  RunView,
  TaskDetailView,
  TaskList,
} from "@ca/contracts";
import { z } from "zod";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly error: string;

  constructor(status: number, error: string, message: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.error = error;
  }
}

export function isApiStatus(error: unknown, status: number) {
  return error instanceof ApiRequestError && error.status === status;
}

export function requestMessage(error: unknown, fallback: string) {
  return error instanceof ApiRequestError ? error.message : fallback;
}

export async function apiFetch<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: "same-origin" });
  if (!response.ok) {
    const body = ApiError.safeParse(await response.json().catch(() => undefined));
    throw new ApiRequestError(
      response.status,
      body.success ? body.data.error : "request_failed",
      body.success ? body.data.message : `Request failed (${response.status}).`,
    );
  }
  if (response.status === 204) return schema.parse(undefined);
  const contentType = response.headers.get("content-type");
  const data: unknown = contentType?.startsWith("text/x-diff")
    ? await response.text()
    : await response.json();
  return schema.parse(data);
}

const diffText = z.string();
const taskPath = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
const runPath = (id: string) => `/v1/runs/${encodeURIComponent(id)}`;

export function devLogin(name: string) {
  return apiFetch("/v1/auth/dev-login", Me, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(DevLoginBody.parse({ name })),
  });
}

export function oidcLogin(token: string) {
  return apiFetch("/v1/auth/oidc", Me, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

export const logout = () => apiFetch("/v1/auth/logout", z.undefined(), { method: "POST" });
export const getMe = (signal?: AbortSignal) => apiFetch("/v1/me", Me, { signal });
export const meQuery = { queryKey: ["me"], queryFn: ({ signal }: { signal: AbortSignal }) => getMe(signal) };
export const getRepos = (signal?: AbortSignal) => apiFetch("/v1/repos", RepoList, { signal });
export const getModels = (signal?: AbortSignal) => apiFetch("/v1/models", ModelList, { signal });
export const getPublicConfig = (signal?: AbortSignal) =>
  apiFetch("/v1/config", PublicConfig, { signal });

export function createTask(body: CreateTaskBody, idempotencyKey: string) {
  return apiFetch("/v1/tasks", CreateTaskResult, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(CreateTaskBody.parse(body)),
  });
}

export function getTasks(cursor: string | null, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "20" });
  if (cursor !== null) params.set("cursor", cursor);
  return apiFetch(`/v1/tasks?${params}`, TaskList, { signal });
}

export const getTask = (id: string, signal?: AbortSignal) =>
  apiFetch(taskPath(id), TaskDetailView, { signal });
export const retryTask = (id: string) => apiFetch(`${taskPath(id)}/retry`, RetryResult, { method: "POST" });
export const retryRun = (id: string) => apiFetch(`${runPath(id)}/retry`, RetryResult, { method: "POST" });
export function addTaskRun(id: string, model: string) {
  return apiFetch(`${taskPath(id)}/runs`, RetryResult, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
}
export const getRun = (id: string, signal?: AbortSignal) => apiFetch(runPath(id), RunView, { signal });
export const cancelRun = (id: string) => apiFetch(`${runPath(id)}/cancel`, CancelResult, { method: "POST" });
export const getDiff = (id: string, signal?: AbortSignal) =>
  apiFetch(`${runPath(id)}/diff`, diffText, { signal });

export const openRunStream = (id: string, after?: number) =>
  new EventSource(`${runPath(id)}/stream${after === undefined ? "" : `?after=${after}`}`);
export const openDashboardStream = () => new EventSource("/v1/stream/runs");
export const openTaskStream = (id: string) =>
  new EventSource(`/v1/tasks/${encodeURIComponent(id)}/stream`);

import { z } from "zod";

export const RUN_STATUSES = [
  "QUEUED",
  "PROVISIONING",
  "RUNNING",
  "FINALIZING",
  "CANCELLING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
] as const;

export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;

export const TERMINAL_STATUSES = [
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
] as const satisfies readonly RunStatus[];
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/** States in which a sandbox exists or might exist. The reaper and the heartbeat look only at these. */
export const ACTIVE_STATUSES = [
  "PROVISIONING",
  "RUNNING",
  "FINALIZING",
  "CANCELLING",
] as const satisfies readonly RunStatus[];

export function isTerminal(status: RunStatus): status is TerminalStatus {
  return (TERMINAL_STATUSES as readonly RunStatus[]).includes(status);
}

/**
 * Every allowed transition. The database enforces each one with a compare-and-set
 * (`UPDATE ... WHERE status IN (<from>)`); this table is the single place that lists them,
 * and the db package's CAS helpers are tested against it.
 */
export const TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  QUEUED: ["PROVISIONING", "CANCELLED", "FAILED"],
  PROVISIONING: ["RUNNING", "CANCELLING", "FAILED", "TIMED_OUT"],
  RUNNING: ["FINALIZING", "CANCELLING", "FAILED", "TIMED_OUT"],
  // Finalizing is deliberately not cancellable: it has side effects outside the database (a pushed branch).
  FINALIZING: ["SUCCEEDED", "FAILED"],
  CANCELLING: ["CANCELLED", "FAILED"],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Statuses a transition to `to` may start from. Used to build CAS `WHERE status IN (...)` clauses. */
export function sourcesOf(to: RunStatus): RunStatus[] {
  return RUN_STATUSES.filter((from) => TRANSITIONS[from].includes(to));
}

export const ERROR_CODES = [
  // Infrastructure: a second attempt could succeed, so these are retried automatically.
  "provision_failed",
  "provision_timeout",
  "sandbox_lost",
  "lost_worker",
  "model_unavailable",
  "clone_unavailable",
  "artifact_upload_failed",
  // The task itself, or a limit: a retry would cost the same and end the same way.
  "refused",
  "max_turns",
  "max_tokens",
  "budget_exceeded",
  "stalled",
  "clone_failed",
  "agent_error",
  "diff_too_large",
  "policy_rejected",
  "policy_workflow_change",
  "policy_codeowners_change",
  "policy_gitmodules_change",
  "policy_branch_protection_change",
  "policy_binary_limit",
  "policy_secret_detected",
  "finalize_failed",
  "repo_grant_revoked",
  "github_access_denied",
  "github_rejected",
  // Retried in FINALIZING by the owner, with the same run and branch.
  "github_unavailable",
  "finalize_deadline_exceeded",
  "retry_exhausted",
  "deadline_exceeded",
] as const;

export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "provision_failed",
  "provision_timeout",
  "sandbox_lost",
  "lost_worker",
  "model_unavailable",
  "clone_unavailable",
  "artifact_upload_failed",
]);

export function isRetryable(code: ErrorCode): boolean {
  return RETRYABLE.has(code);
}

export const MAX_ATTEMPTS = 3;

/** Docker labels shared by providers and the orchestrator. */
export const LABELS = {
  managed: "ca.managed",
  deploymentId: "ca.deployment_id",
  runId: "ca.run_id",
  taskId: "ca.task_id",
} as const;

export const DEFAULT_DEPLOYMENT_ID = "cloud-agents";

/** Configuration for a single run's sandbox. */
export type SandboxSpec = {
  runId: string;
  image: string;
  cpu: number;
  memoryMb: number;
  pidsLimit: number;
  env: Record<string, string>;
  labels: Record<string, string>;
  network: string;
  runtime?: string;
  cmd?: string[];
};

/** Lifecycle states visible to the orchestrator. */
export type SandboxStatus = "running" | "exited" | "missing";

/** Identifies a managed sandbox and its creation time. */
export type SandboxInfo = { sandboxId: string; runId: string; createdAt: Date };

/**
 * The orchestrator never talks to Docker directly. Swapping Docker for gVisor, Firecracker or a hosted service
 * means writing another implementation of this interface.
 */
export interface SandboxProvider {
  /** Idempotent per runId: a second create for the same run returns the existing sandbox. */
  create(spec: SandboxSpec): Promise<{ sandboxId: string }>;
  /** Idempotent: destroying a sandbox that does not exist is success. */
  destroy(sandboxId: string): Promise<void>;
  /** Reports the current sandbox state. */
  status(sandboxId: string): Promise<SandboxStatus>;
  /** Every managed sandbox carrying all the given labels (the reaper uses this to find orphans). */
  list(labels?: Record<string, string>): Promise<SandboxInfo[]>;
}

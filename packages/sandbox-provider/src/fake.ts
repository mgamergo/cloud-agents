import { setTimeout as delay } from "node:timers/promises";
import {
  LABELS,
  type SandboxInfo,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "./types.ts";

/** A fake sandbox and its current state. */
export type FakeSandbox = { sandboxId: string; spec: SandboxSpec; status: SandboxStatus; createdAt: Date };

/** In-memory SandboxProvider for tests. Records every call. */
export class FakeProvider implements SandboxProvider {
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly calls: { op: "create" | "destroy" | "status" | "list"; arg: string }[] = [];
  /** When set, the next create() rejects with this error (then it is cleared). */
  failNextCreate: Error | undefined;
  /** Optional artificial latency for create(), in ms (default 0). */
  createDelayMs: number;

  constructor(opts?: { createDelayMs?: number }) {
    this.createDelayMs = opts?.createDelayMs ?? 0;
  }

  /** Sets the status of an existing fake sandbox. */
  setStatus(sandboxId: string, status: SandboxStatus): void {
    const sandbox = this.sandboxes.get(sandboxId);
    if (sandbox) sandbox.status = status;
  }

  /** Looks up a fake sandbox by its run ID. */
  byRunId(runId: string): FakeSandbox | undefined {
    return this.sandboxes.get(`fake-${runId}`);
  }

  async create(spec: SandboxSpec): Promise<{ sandboxId: string }> {
    this.calls.push({ op: "create", arg: spec.runId });
    if (this.createDelayMs > 0) await delay(this.createDelayMs);

    if (this.failNextCreate) {
      const error = this.failNextCreate;
      this.failNextCreate = undefined;
      throw error;
    }

    const existing = this.byRunId(spec.runId);
    if (existing && existing.status !== "missing") return { sandboxId: existing.sandboxId };

    const sandboxId = `fake-${spec.runId}`;
    this.sandboxes.set(sandboxId, { sandboxId, spec, status: "running", createdAt: new Date() });
    return { sandboxId };
  }

  async destroy(sandboxId: string): Promise<void> {
    this.calls.push({ op: "destroy", arg: sandboxId });
    this.sandboxes.delete(sandboxId);
  }

  async status(sandboxId: string): Promise<SandboxStatus> {
    this.calls.push({ op: "status", arg: sandboxId });
    return this.sandboxes.get(sandboxId)?.status ?? "missing";
  }

  async list(labels: Record<string, string> = {}): Promise<SandboxInfo[]> {
    this.calls.push({ op: "list", arg: JSON.stringify(labels) });
    const requested = Object.entries(labels);
    const sandboxes: SandboxInfo[] = [];

    for (const { sandboxId, spec, createdAt } of this.sandboxes.values()) {
      const sandboxLabels: Record<string, string> = {
        ...spec.labels,
        [LABELS.managed]: "true",
        [LABELS.runId]: spec.runId,
      };
      if (requested.every(([key, value]) => sandboxLabels[key] === value)) {
        sandboxes.push({ sandboxId, runId: spec.runId, createdAt });
      }
    }
    return sandboxes;
  }
}

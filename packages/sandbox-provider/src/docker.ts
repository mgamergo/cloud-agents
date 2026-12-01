import { setTimeout as delay } from "node:timers/promises";
import Docker from "dockerode";
import {
  DEFAULT_DEPLOYMENT_ID,
  LABELS,
  type SandboxInfo,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "./types.ts";

// Covers a cold image start on a busy CI runner; a broken runtime fails fast on its own.
const PROBE_DEADLINE_MS = 60_000;

/** A definitive answer from the runtime check, never retried. */
class RuntimeProbeError extends Error {}

/** Gives retries for the same run a deterministic container name. */
export function containerName(runId: string): string {
  return `run-${runId}`;
}

function statusCodeOf(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "statusCode" in err && typeof err.statusCode === "number") {
    return err.statusCode;
  }
  return undefined;
}

/** Runs each sandbox as a hardened Docker container named run-<runId>. */
export class DockerProvider implements SandboxProvider {
  private readonly docker: Docker;
  private readonly deploymentId: string;

  constructor({
    deploymentId = DEFAULT_DEPLOYMENT_ID,
    docker = new Docker({ timeout: 8_000 }),
  }: { deploymentId?: string; docker?: Docker } = {}) {
    this.docker = docker;
    this.deploymentId = deploymentId;
  }

  async validateRuntime(runtime: string, image: string): Promise<void> {
    const deadline = Date.now() + PROBE_DEADLINE_MS;
    const progress = { step: "info" };
    for (let attempt = 1; ; attempt++) {
      try {
        await this.probeRuntime(runtime, image, deadline, progress);
        return;
      } catch (err) {
        // An HTTP status or a failed check is Docker's answer. A dropped connection is not, so retry it.
        const transient = statusCodeOf(err) === undefined && !(err instanceof RuntimeProbeError);
        if (!transient || Date.now() >= deadline) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `SANDBOX_RUNTIME "${runtime}" failed validation on the Docker daemon at ${progress.step} (attempt ${attempt}): ${reason}`,
            { cause: err },
          );
        }
        await delay(Math.min(500 * attempt, 5000));
      }
    }
  }

  private async probeRuntime(
    runtime: string,
    image: string,
    deadline: number,
    progress: { step: string },
  ): Promise<void> {
    progress.step = "info";
    const info: unknown = await this.docker.info();
    if (
      typeof info !== "object" ||
      info === null ||
      !("Runtimes" in info) ||
      typeof info.Runtimes !== "object" ||
      info.Runtimes === null ||
      !Object.hasOwn(info.Runtimes, runtime)
    ) {
      throw new RuntimeProbeError("Docker does not report the runtime as registered");
    }
    // Docker can report a registered runtime whose executable is missing or unusable.
    progress.step = "create";
    const probe = await this.docker.createContainer({
      Image: image,
      Labels: {
        [LABELS.managed]: "true",
        [LABELS.deploymentId]: this.deploymentId,
        [LABELS.runId]: crypto.randomUUID(),
      },
      Entrypoint: ["/bin/true"],
      User: "1000:1000",
      HostConfig: {
        Runtime: runtime,
        NetworkMode: "none",
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
      },
    });
    try {
      progress.step = "start";
      await probe.start();
      // wait() is one long-poll request and would hit the client's per-request timeout on a busy
      // daemon, so poll short inspects against the deadline instead.
      progress.step = "inspect";
      for (;;) {
        const { State } = await probe.inspect();
        if (State.Status === "exited" || State.Status === "dead") {
          if (State.ExitCode !== 0)
            throw new RuntimeProbeError("runtime startup probe exited unsuccessfully");
          return;
        }
        if (Date.now() >= deadline)
          throw new RuntimeProbeError("runtime startup probe did not finish in time");
        await delay(250);
      }
    } finally {
      await probe.remove({ force: true, v: true }).catch(() => {
        // The probe is labelled with this deployment, so the reaper removes a leftover.
      });
    }
  }

  private owns(labels: Record<string, string>): boolean {
    return labels[LABELS.managed] === "true" && labels[LABELS.deploymentId] === this.deploymentId;
  }

  async create(spec: SandboxSpec): Promise<{ sandboxId: string }> {
    const name = containerName(spec.runId);
    const memoryBytes = spec.memoryMb * 1024 * 1024;
    let container: Docker.Container;

    try {
      container = await this.docker.createContainer({
        name,
        Image: spec.image,
        ...(spec.cmd === undefined ? {} : { Cmd: spec.cmd }),
        User: "1000:1000",
        // An anonymous volume: no name, so removing the container with v: true removes the workspace too.
        Volumes: { "/workspace": {} },
        WorkingDir: "/workspace",
        Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
        Labels: {
          ...spec.labels,
          [LABELS.managed]: "true",
          [LABELS.deploymentId]: this.deploymentId,
          [LABELS.runId]: spec.runId,
        },
        HostConfig: {
          NanoCpus: Math.round(spec.cpu * 1e9),
          Memory: memoryBytes,
          MemorySwap: memoryBytes,
          PidsLimit: spec.pidsLimit,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges"],
          ReadonlyRootfs: true,
          Tmpfs: {
            "/tmp": "rw,nosuid,size=512m",
            "/home/agent": "rw,nosuid,size=256m,uid=1000,gid=1000,mode=0755",
          },
          NetworkMode: spec.network,
          RestartPolicy: { Name: "no" },
          AutoRemove: false,
          ...(spec.runtime === undefined ? {} : { Runtime: spec.runtime }),
        },
      });
    } catch (err) {
      if (statusCodeOf(err) !== 409) throw err;

      const existing = this.docker.getContainer(name);
      const info = await existing.inspect();
      if (!this.owns(info.Config.Labels ?? {}) || info.Config.Labels[LABELS.runId] !== spec.runId) {
        throw new Error(`Container name ${name} belongs to a different container`);
      }
      // Never restart an existing sandbox that exited: that would run the agent a second time. The
      // caller sees "exited" through status() and the watchdog or reaper deals with it.
      return { sandboxId: info.Id };
    }

    try {
      await container.start();
    } catch (err) {
      // Nobody learns the id of a container that failed to start, so remove it (and its volume) here.
      await container.remove({ force: true, v: true }).catch(() => {});
      throw err;
    }
    return { sandboxId: container.id };
  }

  async destroy(sandboxId: string): Promise<void> {
    try {
      const container = this.docker.getContainer(sandboxId);
      const info = await container.inspect();
      if (!this.owns(info.Config.Labels ?? {})) return;
      await this.docker.getContainer(info.Id).remove({ force: true, v: true });
    } catch (err) {
      const statusCode = statusCodeOf(err);
      if (statusCode === 404) return;
      if (
        statusCode === 409 &&
        err instanceof Error &&
        err.message.includes("removal of container") &&
        err.message.includes("is already in progress")
      ) {
        return;
      }
      throw err;
    }
  }

  async status(sandboxId: string): Promise<SandboxStatus> {
    try {
      const info = await this.docker.getContainer(sandboxId).inspect();
      if (!this.owns(info.Config.Labels ?? {})) return "missing";
      return info.State.Running ? "running" : "exited";
    } catch (err) {
      if (statusCodeOf(err) === 404) return "missing";
      throw err;
    }
  }

  async list(labels: Record<string, string> = {}): Promise<SandboxInfo[]> {
    const required = Object.entries({
      ...labels,
      [LABELS.managed]: "true",
      [LABELS.deploymentId]: this.deploymentId,
    });
    const containers = await this.docker.listContainers({
      all: true,
      filters: {
        label: required.map(([key, value]) => `${key}=${value}`),
      },
    });

    return containers.flatMap((container) => {
      const runId = container.Labels[LABELS.runId];
      if (runId === undefined || !required.every(([key, value]) => container.Labels[key] === value))
        return [];
      return [{ sandboxId: container.Id, runId, createdAt: new Date(container.Created * 1000) }];
    });
  }
}

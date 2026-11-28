import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerProvider, LABELS, type SandboxSpec } from "./index.ts";

const suiteId = crypto.randomUUID();
const suiteLabels = { "ca.test": suiteId };
const docker = new Docker();
const provider = new DockerProvider();

function spec(cmd = ["sleep", "300"]): SandboxSpec {
  const runId = crypto.randomUUID();
  return {
    runId,
    image: "alpine:3.22",
    cmd,
    network: "none",
    cpu: 0.5,
    memoryMb: 128,
    pidsLimit: 64,
    env: { RUN_ID: runId, HELLO: "world" },
    labels: { [LABELS.taskId]: "t1", ...suiteLabels },
  };
}

// CI runners start with no images; pull the test image once if it is missing.
beforeAll(async () => {
  try {
    await docker.getImage("alpine:3.22").inspect();
  } catch {
    const stream = await docker.pull("alpine:3.22");
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}, 120_000);

afterAll(async () => {
  const sandboxes = await provider.list(suiteLabels);
  await Promise.all(sandboxes.map(({ sandboxId }) => provider.destroy(sandboxId)));
});

describe("DockerProvider", { timeout: 60_000 }, () => {
  it("creates a hardened, labelled, limited container", async () => {
    const run = spec();
    const { sandboxId } = await provider.create(run);
    const { Config, HostConfig, Name, State } = await docker.getContainer(sandboxId).inspect();

    expect(Config.User).toBe("1000:1000");
    expect(HostConfig.ReadonlyRootfs).toBe(true);
    expect(HostConfig.CapDrop).toContain("ALL");
    expect(HostConfig.SecurityOpt).toContain("no-new-privileges");
    expect(HostConfig.Memory).toBe(128 * 1024 * 1024);
    expect(HostConfig.MemorySwap).toBe(128 * 1024 * 1024);
    expect(HostConfig.PidsLimit).toBe(64);
    expect(HostConfig.NetworkMode).toBe("none");
    expect(Config.Labels[LABELS.managed]).toBe("true");
    expect(Config.Labels[LABELS.runId]).toBe(run.runId);
    expect(Config.Env).toContain("HELLO=world");
    expect(Name).toBe(`/run-${run.runId}`);
    expect(State.Running).toBe(true);

    await provider.destroy(sandboxId);
  });

  it("create is idempotent per run", async () => {
    const run = spec();
    const first = await provider.create(run);
    const second = await provider.create(run);

    expect(second.sandboxId).toBe(first.sandboxId);
    const sandboxes = await provider.list({ [LABELS.runId]: run.runId });
    expect(sandboxes.map(({ sandboxId }) => sandboxId)).toEqual([first.sandboxId]);

    await provider.destroy(first.sandboxId);
  });

  it("status and destroy", async () => {
    const { sandboxId } = await provider.create(spec());

    await expect(provider.status(sandboxId)).resolves.toBe("running");
    await provider.destroy(sandboxId);
    await expect(provider.status(sandboxId)).resolves.toBe("missing");
    await expect(provider.destroy(sandboxId)).resolves.toBeUndefined();
  });

  it("list finds managed sandboxes by label", async () => {
    const first = spec();
    const second = spec();
    const { sandboxId } = await provider.create(first);
    await provider.create(second);

    const sandboxes = await provider.list(suiteLabels);
    expect(sandboxes.map(({ runId }) => runId).sort()).toEqual([first.runId, second.runId].sort());

    await provider.destroy(sandboxId);
    const remaining = await provider.list(suiteLabels);
    expect(remaining.map(({ runId }) => runId)).toEqual([second.runId]);
  });

  it("the container cannot write outside its writable mounts", async () => {
    const run = spec([
      "sh",
      "-c",
      "touch /etc/x 2>/dev/null && echo writable || echo readonly; touch /tmp/ok && echo tmp-ok",
    ]);
    const { sandboxId } = await provider.create(run);

    await expect.poll(() => provider.status(sandboxId), { timeout: 10_000 }).toBe("exited");
    const logs = await docker.getContainer(sandboxId).logs({ stdout: true, stderr: true });
    const output = logs.toString();
    expect(output).toContain("readonly");
    expect(output).toContain("tmp-ok");
  });
});

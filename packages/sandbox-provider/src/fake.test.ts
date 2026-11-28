import { describe, expect, it } from "vitest";
import { FakeProvider, LABELS, type SandboxSpec } from "./index.ts";

function spec(runId: string, labels: Record<string, string> = {}): SandboxSpec {
  return {
    runId,
    image: "cloud-agents/sandbox:dev",
    cpu: 0.5,
    memoryMb: 128,
    pidsLimit: 64,
    env: { RUN_ID: runId },
    labels,
    network: "none",
  };
}

describe("FakeProvider", () => {
  it("creates a sandbox only once per runId", async () => {
    const provider = new FakeProvider();
    const run = spec("r1");
    const result = await provider.create(run);

    expect(result).toEqual({ sandboxId: "fake-r1" });
    await expect(provider.create(run)).resolves.toEqual(result);
    expect(provider.sandboxes.size).toBe(1);
    expect(provider.byRunId(run.runId)?.sandboxId).toBe(result.sandboxId);
    expect(provider.calls).toEqual([
      { op: "create", arg: "r1" },
      { op: "create", arg: "r1" },
    ]);
  });

  it("rejects the next create once and clears the error", async () => {
    const provider = new FakeProvider();
    const run = spec("r1");
    const error = new Error("create failed");
    provider.failNextCreate = error;

    await expect(provider.create(run)).rejects.toBe(error);
    expect(provider.failNextCreate).toBeUndefined();
    await expect(provider.create(run)).resolves.toEqual({ sandboxId: "fake-r1" });
  });

  it("destroys a missing sandbox successfully", async () => {
    const provider = new FakeProvider();

    await expect(provider.destroy("missing")).resolves.toBeUndefined();
    expect(provider.calls).toEqual([{ op: "destroy", arg: "missing" }]);
  });

  it("lists sandboxes carrying all requested labels", async () => {
    const provider = new FakeProvider();
    await provider.create(spec("r1", { [LABELS.taskId]: "t1", [LABELS.managed]: "false" }));
    await provider.create(spec("r2", { [LABELS.taskId]: "t2" }));
    const labels = { [LABELS.taskId]: "t1", [LABELS.managed]: "true", [LABELS.runId]: "r1" };

    await expect(provider.list(labels)).resolves.toEqual([
      { sandboxId: "fake-r1", runId: "r1", createdAt: expect.any(Date) },
    ]);
    expect(provider.calls.at(-1)).toEqual({ op: "list", arg: JSON.stringify(labels) });
  });

  it("reports the status set by setStatus", async () => {
    const provider = new FakeProvider();
    const { sandboxId } = await provider.create(spec("r1"));

    await expect(provider.status(sandboxId)).resolves.toBe("running");
    provider.setStatus(sandboxId, "exited");
    await expect(provider.status(sandboxId)).resolves.toBe("exited");
    provider.setStatus(sandboxId, "missing");
    await expect(provider.status(sandboxId)).resolves.toBe("missing");
  });
});

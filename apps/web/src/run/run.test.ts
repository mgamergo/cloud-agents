import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "../stream/reducer";
import { axisTicks, buildTimeline } from "./timeline";
import { summarizeTool } from "./tool";

const t0 = Date.parse("2026-11-28T08:00:00.000Z");
const iso = (seconds: number) => new Date(t0 + seconds * 1_000).toISOString();

function bash(command: string, result: Partial<NonNullable<ToolItem["result"]>> = {}): ToolItem {
  return {
    kind: "tool",
    at: t0 + 10_000,
    toolUseId: command,
    name: "bash",
    input: { command },
    result: { at: t0 + 12_000, output: "", isError: false, truncated: false, ...result },
  };
}

describe("summarizeTool", () => {
  it("reads test results from the exit code", () => {
    expect(summarizeTool(bash("npm test", { exitCode: 0 }), true)).toMatchObject({
      kind: "test",
      state: "ok",
    });
    expect(summarizeTool(bash("pytest -q", { exitCode: 2 }), true)).toMatchObject({
      kind: "test",
      state: "failed",
    });
    expect(summarizeTool(bash("npm test", { output: "[exit code: 1]", isError: true }), true).state).toBe(
      "failed",
    );
  });

  it("does not trust exit 0 from a pipe when the runner reports failures", () => {
    const failing = bash("npm test 2>&1 | tail -25", { exitCode: 0, output: "ℹ pass 1\nℹ fail 1\n" });
    expect(summarizeTool(failing, true).state).toBe("failed");
    const truncated = bash("npm test 2>&1 | tail -25", {
      exitCode: 0,
      output: "ℹ todo 0\n\n✖ failing tests:\n",
    });
    expect(summarizeTool(truncated, true)).toMatchObject({ kind: "test", state: "failed" });
    const passing = bash("npm test 2>&1 | tail -25", {
      exitCode: 0,
      output: "# pass 2\n# fail 0\n# cancelled 0\n",
    });
    expect(summarizeTool(passing, true)).toMatchObject({ kind: "test", state: "ok" });
    for (const command of [
      "npm test\necho done",
      "npm test; echo done",
      "npm test || true",
      "npm test | grep pass",
    ]) {
      const masked = bash(command, { exitCode: 0, output: "ℹ pass 3\n" });
      expect(summarizeTool(masked, true).kind).toBe("command");
    }
    expect(summarizeTool(bash("npm test 2>&1 && echo done", { exitCode: 0 }), true)).toMatchObject({
      kind: "test",
      state: "ok",
    });
    const pytest = bash("pytest -q 2>&1 | tail -20", { exitCode: 0, output: "1 passed, 1 error in 0.15s\n" });
    expect(summarizeTool(pytest, true).kind).toBe("command");
    const unknown = bash("npm test 2>&1 | tail -1", { exitCode: 0, output: "duration_ms 61\n" });
    expect(summarizeTool(unknown, true)).toMatchObject({ kind: "command", state: "ok" });
  });

  it("does not treat typecheck, version checks or echoed text as a test run", () => {
    for (const command of ["npm run typecheck", "echo bun run test", "vitest --version"]) {
      expect(summarizeTool(bash(command), true).kind).toBe("command");
    }
    expect(summarizeTool(bash("cd apps/web && bun test"), true).kind).toBe("test");
  });
});

describe("buildTimeline", () => {
  const log: Item = { kind: "log", at: t0 + 5_000, seq: 1, level: "info", message: "checked out" };
  const message: Item = { kind: "message", at: t0 + 8_000, messageId: "m", text: "Looking" };
  const run = {
    createdAt: iso(0),
    startedAt: iso(2),
    finalizingStartedAt: iso(20),
    finishedAt: iso(24),
  };
  const seconds = (value: number) => (value - t0) / 1_000;

  it("splits a finished run into consecutive phases", () => {
    const timeline = buildTimeline(run, [log, message, bash("ls")], "SUCCEEDED", t0 + 99_000);
    expect(timeline.phases.map(({ label, start, end }) => [label, seconds(start), seconds(end)])).toEqual([
      ["Queued", 0, 2],
      ["Sandbox", 2, 5],
      ["Agent", 5, 20],
      ["Publish", 20, 24],
    ]);
    expect(timeline.phases[2]?.spans).toMatchObject([{ item: 2, start: t0 + 10_000, end: t0 + 12_000 }]);
  });

  it("keeps spans inside the agent phase when the sandbox clock is ahead", () => {
    const skewed = { ...bash("ls"), at: t0 + 60_000 };
    const [span] = buildTimeline(run, [log, message, skewed], "SUCCEEDED", t0).phases[2]?.spans ?? [];
    expect([seconds(span?.start ?? 0), seconds(span?.end ?? 0)]).toEqual([20, 20]);
  });

  it("does not count queue time as work for a run cancelled before it started", () => {
    const cancelled = { createdAt: iso(0), startedAt: null, finalizingStartedAt: null, finishedAt: iso(9) };
    const { phases } = buildTimeline(cancelled, [], "CANCELLED", t0 + 99_000);
    expect(phases.map(({ label, end }) => [label, seconds(end)])).toEqual([["Queued", 9]]);
  });

  it("does not start the agent phase when the clone fails", () => {
    const failed: Item = {
      kind: "error",
      at: t0 + 6_000,
      seq: 2,
      code: "clone_failed",
      message: "no access",
    };
    const { phases } = buildTimeline({ ...run, finalizingStartedAt: null }, [log, failed], "FAILED", t0);
    expect(phases.map(({ label }) => label)).toEqual(["Queued", "Sandbox"]);
  });

  it("extends an unfinished tool call to now", () => {
    const live = { ...run, finalizingStartedAt: null, finishedAt: null };
    const { result: _, ...pending } = bash("sleep 60");
    const [span] =
      buildTimeline(live, [log, message, pending], "RUNNING", t0 + 30_000).phases[2]?.spans ?? [];
    expect(span).toMatchObject({ end: t0 + 30_000, tool: { state: "running", durationMs: null } });
    const [cut] = buildTimeline(run, [log, message, pending], "CANCELLED", t0).phases[2]?.spans ?? [];
    expect(cut).toMatchObject({ end: t0 + 20_000, tool: { state: "stopped" } });
  });
});

it("picks round axis marks", () => {
  expect(axisTicks(14_000)).toEqual([0, 5_000, 10_000]);
  expect(axisTicks(4_200)).toEqual([0, 1_000, 2_000, 3_000, 4_000]);
  expect(axisTicks(960)).toEqual([0, 200, 400, 600, 800]);
});

import type { RunEvent } from "@ca/contracts";
import { expect, it } from "vitest";
import { classifyToolActivity } from "./classify";
import { toggleModelSelection } from "./model";

function event(seq: number, type: "tool.call" | "tool.result", toolUseId: string, extra: object): RunEvent {
  const base = {
    runId: "b32a32c9-53fc-43d7-b742-33f98bb91c33",
    seq,
    ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
  };
  return (
    type === "tool.call"
      ? { ...base, type, payload: { toolUseId, name: "bash", input: extra } }
      : { ...base, type, payload: { toolUseId, output: "", isError: false, truncated: false, ...extra } }
  ) as RunEvent;
}

it("classifies shell tests as pass or fail from their exit code", () => {
  const events = [
    event(1, "tool.call", "a", { command: "npm test" }),
    event(2, "tool.result", "a", { exitCode: 0 }),
    event(3, "tool.call", "b", { command: "pytest -q" }),
    event(4, "tool.result", "b", { exitCode: 2, isError: true }),
  ];
  expect(classifyToolActivity(events).map((item) => item.kind)).toEqual(["tests-pass", "tests-fail"]);
});

it("limits picker selection to four and toggles entries", () => {
  expect(toggleModelSelection([], "a")).toEqual(["a"]);
  expect(toggleModelSelection(["a"], "a")).toEqual([]);
  expect(toggleModelSelection(["a", "b", "c", "d"], "e")).toEqual(["a", "b", "c", "d"]);
});

it("does not treat typecheck or echoed test text as a test invocation", () => {
  const events = [
    event(1, "tool.call", "a", { command: "npm run typecheck" }),
    event(2, "tool.result", "a", { exitCode: 0 }),
    event(3, "tool.call", "b", { command: "echo bun run test" }),
    event(4, "tool.result", "b", { exitCode: 0 }),
    event(5, "tool.call", "c", { command: "bun run test" }),
    event(6, "tool.result", "c", { exitCode: 0 }),
  ];
  expect(classifyToolActivity(events).map((item) => item.kind)).toEqual(["shell", "shell", "tests-pass"]);

  const prefixed = [
    event(1, "tool.call", "a", { command: "cd apps/web && bun test" }),
    event(2, "tool.result", "a", { exitCode: 0 }),
    event(3, "tool.call", "b", { command: "vitest --version" }),
    event(4, "tool.result", "b", { exitCode: 0 }),
  ];
  expect(classifyToolActivity(prefixed).map((item) => item.kind)).toEqual(["tests-pass", "shell"]);
});

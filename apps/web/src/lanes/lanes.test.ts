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

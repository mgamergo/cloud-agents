import type { RunEvent } from "@ca/contracts";
import { describe, expect, it } from "vitest";
import { initialState, reducer, resolveStatus } from "./reducer";

const at = Date.parse("2026-11-28T08:00:00.000Z");
const envelope = { runId: "b32a32c9-53fc-43d7-b742-33f98bb91c33", ts: "2026-11-28T08:00:00.000Z" };
const log = (seq: number): RunEvent => ({
  ...envelope,
  seq,
  type: "log",
  ephemeral: false,
  payload: { level: "info", message: String(seq) },
});

describe("transcript reducer", () => {
  it("ignores duplicate and out-of-order events within and across batches", () => {
    const first = reducer(initialState, { kind: "events", events: [log(1), log(3), log(3), log(2)] });
    expect(first.items.map((item) => item.kind === "log" && item.seq)).toEqual([1, 3]);
    expect(first.lastSeq).toBe(3);
    expect(reducer(first, { kind: "events", events: [log(2), log(3)] })).toBe(first);
  });

  it("joins deltas and replaces the draft with the final message", () => {
    const draft = reducer(initialState, {
      kind: "events",
      events: [
        {
          ...envelope,
          seq: 1,
          type: "message.delta",
          ephemeral: true,
          payload: { messageId: "m1", delta: "Hel" },
        },
        {
          ...envelope,
          seq: 2,
          type: "message.delta",
          ephemeral: true,
          payload: { messageId: "m1", delta: "lo" },
        },
      ],
    });
    expect(draft.drafts).toEqual({ m1: "Hello" });
    const final = reducer(draft, {
      kind: "events",
      events: [
        {
          ...envelope,
          seq: 3,
          type: "message",
          ephemeral: false,
          payload: { messageId: "m1", text: "Hello!" },
        },
      ],
    });
    expect(final.drafts).toEqual({});
    expect(final.items).toEqual([{ kind: "message", at, messageId: "m1", text: "Hello!" }]);
    expect(draft.drafts).toEqual({ m1: "Hello" });
  });

  it("attaches a result to its call and displays unmatched results", () => {
    const result = { output: "hello", isError: false, truncated: true };
    const call = { toolUseId: "t1", name: "bash", input: { command: "echo hello" } };
    const pending = reducer(initialState, {
      kind: "events",
      events: [{ ...envelope, seq: 1, type: "tool.call", ephemeral: false, payload: call }],
    });
    const resolved = reducer(pending, {
      kind: "events",
      events: [
        log(2),
        {
          ...envelope,
          seq: 3,
          type: "tool.result",
          ephemeral: false,
          payload: { toolUseId: "unknown", ...result },
        },
        {
          ...envelope,
          seq: 4,
          type: "tool.result",
          ephemeral: false,
          payload: { toolUseId: "t1", ...result },
        },
      ],
    });
    expect(resolved.items).toHaveLength(3);
    expect(resolved.items[0]).toEqual({ kind: "tool", at, ...call, result: { at, ...result } });
    expect(resolved.items[2]).toEqual({
      kind: "tool",
      at,
      toolUseId: "unknown",
      name: "unknown tool",
      input: null,
      result: { at, ...result },
    });
    expect(pending.items[0]).toEqual({ kind: "tool", at, ...call });
  });

  it("sums all usage counters", () => {
    const usage = { inputTokens: 2, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 1 };
    const state = reducer(initialState, {
      kind: "events",
      events: [
        { ...envelope, seq: 1, type: "usage", ephemeral: false, payload: usage },
        { ...envelope, seq: 2, type: "usage", ephemeral: false, payload: usage },
      ],
    });
    expect(state.usage).toEqual({
      inputTokens: 4,
      outputTokens: 10,
      cacheReadTokens: 8,
      cacheWriteTokens: 2,
    });
  });

  it("applies 1,000 events in one call", () => {
    const state = reducer(initialState, {
      kind: "events",
      events: Array.from({ length: 1_000 }, (_, i) => log(i + 1)),
    });
    expect(state.lastSeq).toBe(1_000);
    expect(state.items).toHaveLength(1_000);
    expect(state.items[999]).toEqual({ kind: "log", at, seq: 1_000, level: "info", message: "1000" });
    expect(initialState.items).toEqual([]);
  });
});

it("uses a snapshot only when it advances the stream status", () => {
  expect(resolveStatus("RUNNING", "FINALIZING")).toBe("FINALIZING");
  expect(resolveStatus("RUNNING", "SUCCEEDED")).toBe("SUCCEEDED");
  expect(resolveStatus("FINALIZING", "RUNNING")).toBe("FINALIZING");
  expect(resolveStatus("CANCELLED", "CANCELLING")).toBe("CANCELLED");
});

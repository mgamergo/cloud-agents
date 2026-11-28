import { describe, expect, it } from "vitest";
import {
  ACTIVE_STATUSES,
  canTransition,
  isRetryable,
  isTerminal,
  RUN_STATUSES,
  sourcesOf,
  TERMINAL_STATUSES,
  TRANSITIONS,
} from "./status.ts";

describe("run state machine", () => {
  it("never leaves a terminal state", () => {
    for (const s of TERMINAL_STATUSES) {
      expect(TRANSITIONS[s]).toEqual([]);
      for (const to of RUN_STATUSES) expect(canTransition(s, to)).toBe(false);
    }
  });

  it("partitions statuses into queued, active and terminal", () => {
    const all = new Set<string>(["QUEUED", ...ACTIVE_STATUSES, ...TERMINAL_STATUSES]);
    expect(all.size).toBe(RUN_STATUSES.length);
    expect(ACTIVE_STATUSES.some(isTerminal)).toBe(false);
  });

  it("allows the happy path", () => {
    const edges = [
      ["QUEUED", "PROVISIONING"],
      ["PROVISIONING", "RUNNING"],
      ["RUNNING", "FINALIZING"],
      ["FINALIZING", "SUCCEEDED"],
    ] as const;
    for (const [from, to] of edges) expect(canTransition(from, to)).toBe(true);
  });

  it("does not allow cancelling a finalizing run", () => {
    expect(canTransition("FINALIZING", "CANCELLING")).toBe(false);
    expect(canTransition("FINALIZING", "CANCELLED")).toBe(false);
  });

  it("only cancels a queued run directly, because no sandbox exists yet", () => {
    expect(sourcesOf("CANCELLED").sort()).toEqual(["CANCELLING", "QUEUED"]);
    expect(sourcesOf("CANCELLING").sort()).toEqual(["PROVISIONING", "RUNNING"]);
  });

  it("retries only infrastructure failures", () => {
    expect(isRetryable("sandbox_lost")).toBe(true);
    expect(isRetryable("refused")).toBe(false);
    expect(isRetryable("budget_exceeded")).toBe(false);
  });
});

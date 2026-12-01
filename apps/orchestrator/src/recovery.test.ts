import type { RunStatus } from "@ca/contracts";
import type { OwnershipState } from "@ca/db";
import { expect, it } from "vitest";
import { recoveryAction, shouldReap } from "./recovery.ts";

it.each([
  ["QUEUED", null, null],
  ["PROVISIONING", "lost_worker", "sandbox_lost"],
  ["RUNNING", "resume", "sandbox_lost"],
  ["FINALIZING", "finalize", "finalize"],
  ["CANCELLING", "cancel", "cancel"],
  ["SUCCEEDED", null, null],
  ["CANCELLED", null, null],
  ["FAILED", null, null],
  ["TIMED_OUT", null, null],
] satisfies [RunStatus, string | null, string | null][])(
  "maps %s to its recovery action with or without a live sandbox",
  (status, alive, dead) => {
    expect(recoveryAction(status, "running")).toBe(alive);
    expect(recoveryAction(status, "exited")).toBe(dead);
    expect(recoveryAction(status, "missing")).toBe(dead);
  },
);

it("reaps only old containers whose run cannot use them", () => {
  const box = { runId: "run", sandboxId: "box", createdAt: new Date(1000) };
  const live: OwnershipState = { id: "run", status: "RUNNING", workerId: "owner", sandboxId: "box" };
  expect(shouldReap(box, undefined, 999)).toBe(false);
  expect(shouldReap(box, undefined, 1000)).toBe(true);
  expect(shouldReap(box, live, 1000)).toBe(false);
  expect(shouldReap(box, { ...live, sandboxId: null }, 1000)).toBe(false);
  expect(shouldReap(box, { ...live, sandboxId: "different" }, 1000)).toBe(true);
  expect(shouldReap(box, { ...live, status: "FAILED" }, 1000)).toBe(true);
  expect(shouldReap(box, { ...live, status: "FINALIZING" }, 1000)).toBe(true);
  expect(shouldReap(box, { ...live, status: "QUEUED" }, 1000)).toBe(true);
});

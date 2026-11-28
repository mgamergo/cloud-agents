import { expect, it } from "vitest";
import { SelfFence } from "./fence.ts";

it("starts healthy, closes after the heartbeat window, and reopens on success", () => {
  let now = 1000;
  const selfFenceMs = 20000;
  const fence = new SelfFence(selfFenceMs, () => now);
  expect(fence.canAct()).toBe(true);

  now += selfFenceMs + 1;
  expect(fence.canAct()).toBe(false);

  fence.heartbeatSucceeded();
  expect(fence.canAct()).toBe(true);
});

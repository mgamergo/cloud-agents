import { describe, expect, it } from "vitest";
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

describe("SelfFence send-time stamping", () => {
  it("counts the window from when the heartbeat was sent, not when its reply arrived", () => {
    let t = 0;
    const fence = new SelfFence(20_000, () => t);
    const sentAt = fence.stamp(); // t = 0
    t = 15_000; // a slow reply
    fence.heartbeatSucceeded(sentAt);
    t = 20_001;
    expect(fence.canAct()).toBe(false);
  });
});

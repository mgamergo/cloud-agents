import { expect, it } from "vitest";
import { newTraceParent, retryDelaySeconds } from "./fail.ts";

it("doubles automatic retry delays, adds bounded jitter and caps the result", () => {
  expect(retryDelaySeconds(1, 0)).toBe(30);
  expect(retryDelaySeconds(1, 0.5)).toBe(35);
  expect(retryDelaySeconds(2, 0.9)).toBe(69);
  expect(retryDelaySeconds(3, 0.5)).toBe(120);
  expect(retryDelaySeconds(100, 1)).toBe(120);
});

it("generates valid non-zero W3C traceparents for automatic retries", () => {
  const first = newTraceParent();
  const second = newTraceParent();
  expect(first).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  expect(first.slice(3, 35)).not.toBe("0".repeat(32));
  expect(first.slice(36, 52)).not.toBe("0".repeat(16));
  expect(first).not.toBe(second);
});

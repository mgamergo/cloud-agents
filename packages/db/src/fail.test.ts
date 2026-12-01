import { expect, it } from "vitest";
import { retryDelaySeconds } from "./fail.ts";

it("doubles automatic retry delays, adds bounded jitter and caps the result", () => {
  expect(retryDelaySeconds(1, 0)).toBe(30);
  expect(retryDelaySeconds(1, 0.5)).toBe(35);
  expect(retryDelaySeconds(2, 0.9)).toBe(69);
  expect(retryDelaySeconds(3, 0.5)).toBe(120);
  expect(retryDelaySeconds(100, 1)).toBe(120);
});

import { expect, it } from "vitest";
import { connectionLimiter, writeLimiter } from "./limits.ts";

it("counts writes per owner and resets at the end of each owner's window", () => {
  let time = 0;
  const take = writeLimiter(2, () => time);
  expect(take("alice")).toBeUndefined();
  time = 1_500;
  expect(take("alice")).toBeUndefined();
  expect(take("alice")).toBe(59);
  expect(take("bob")).toBeUndefined();
  time = 59_999;
  expect(take("alice")).toBe(1);
  expect(take("bob")).toBeUndefined();
  time = 60_000;
  expect(take("alice")).toBeUndefined();
  expect(take("bob")).toBe(2);
});

it("shares one connection count per owner and releases each slot once", () => {
  const acquire = connectionLimiter(1);
  const release = acquire("alice");
  expect(release).toBeTypeOf("function");
  expect(acquire("alice")).toBeUndefined();
  expect(acquire("bob")).toBeTypeOf("function");
  release?.();
  expect(acquire("alice")).toBeTypeOf("function");
  release?.();
  expect(acquire("alice")).toBeUndefined();
});

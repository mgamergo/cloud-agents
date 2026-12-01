import { expect, it } from "vitest";
import { stagingBudget } from "./body.ts";

it("refuses reservations past capacity and reuses released space", () => {
  const reserve = stagingBudget(17, 8);
  const first = reserve();
  const second = reserve();
  expect(first).toBeTypeOf("function");
  expect(second).toBeTypeOf("function");
  expect(reserve()).toBeUndefined();
  first?.();
  expect(reserve()).toBeTypeOf("function");
  expect(reserve()).toBeUndefined();
});

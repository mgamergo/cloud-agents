import { expect, it } from "vitest";
import { costUsd } from "./cost.ts";

it("prices catalog models independently", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(costUsd(usage, "deepseek/deepseek-v4.1-flash")).toBe(0.53);
  expect(costUsd(usage, "claude-opus-5-5")).toBe(24);
  expect(costUsd(usage, null, "qwen/qwen4-35b-a3b")).toBe(0.42);
});

it("meters Claude cache reads and writes", () => {
  expect(
    costUsd(
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 },
      "claude-opus-5-5",
    ),
  ).toBe(5.2);
});

it("prices a backwards-compatible configured model with the conservative default table", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  expect(costUsd(usage, "anthropic/claude-future", "anthropic/claude-future")).toBe(4);
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCost, formatDuration, formatPreciseDuration, formatTokens, relativeTime } from "./format";

afterEach(() => vi.useRealTimers());

describe("format", () => {
  it("formats elapsed time in seconds, minutes, and hours", () => {
    expect(formatDuration(-1)).toBe("0s");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(185_000)).toBe("3m 05s");
    expect(formatDuration(3_720_000)).toBe("1h 02m");
  });

  it("shows sub-second precision for short steps", () => {
    expect(formatPreciseDuration(240)).toBe("240ms");
    expect(formatPreciseDuration(3_460)).toBe("3.5s");
    expect(formatPreciseDuration(42_000)).toBe("42s");
  });

  it("uses additional precision below one cent", () => {
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(0.01)).toBe("$0.01");
    expect(formatCost(1.234)).toBe("$1.23");
  });

  it("formats token counts", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(12_345)).toBe("12.3k");
  });

  it("shows relative times for the last day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 12));
    expect(relativeTime(new Date(2026, 10, 28, 11, 59, 42).toISOString())).toBe("just now");
    expect(relativeTime(new Date(2026, 10, 28, 11, 56).toISOString())).toBe("4m ago");
    expect(relativeTime(new Date(2026, 10, 28, 10).toISOString())).toBe("2h ago");
    expect(relativeTime(new Date(2026, 10, 27, 12).toISOString())).toBe("Nov 27");
    expect(relativeTime(new Date(2025, 10, 27, 12).toISOString())).toBe("Nov 27, 2025");
  });
});

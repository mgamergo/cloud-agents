import { describe, expect, it } from "vitest";
import { configFromEnv } from "./config.ts";

const base = { RUN_TOKEN_SECRET: "s".repeat(32) };

describe("configFromEnv", () => {
  it("accepts the defaults", () => {
    expect(configFromEnv(base)).toMatchObject({
      leaseSeconds: 30,
      reapMs: 30_000,
      orphanGraceMs: 120_000,
      finalizingMinutes: 5,
      maxFinalizers: 2,
    });
  });

  it("rejects a self-fence window that outlives the lease, or a heartbeat that cannot keep up", () => {
    expect(() => configFromEnv({ ...base, LEASE_SECONDS: "5" })).toThrow(/invalid timing/);
    expect(() => configFromEnv({ ...base, HEARTBEAT_MS: "15000" })).toThrow(/invalid timing/);
  });
});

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
      adminPort: 9091,
      sandboxEnv: { agentModel: "claude-opus-5-5" },
    });
  });

  it("accepts an agent model override and rejects a blank model", () => {
    expect(configFromEnv({ ...base, AGENT_MODEL: "qwen/qwen4-35b-a3b" }).sandboxEnv.agentModel).toBe(
      "qwen/qwen4-35b-a3b",
    );
    expect(() => configFromEnv({ ...base, AGENT_MODEL: " " })).toThrow(/AGENT_MODEL/);
  });

  it("rejects a self-fence window that outlives the lease, or a heartbeat that cannot keep up", () => {
    expect(() => configFromEnv({ ...base, LEASE_SECONDS: "5" })).toThrow(/invalid timing/);
    expect(() => configFromEnv({ ...base, HEARTBEAT_MS: "15000" })).toThrow(/invalid timing/);
  });
});

it("defaults to runc and selects the configured runtime and deployment", () => {
  expect(configFromEnv(base)).toMatchObject({ deploymentId: "cloud-agents", sandbox: { runtime: "runc" } });
  expect(configFromEnv({ ...base, SANDBOX_RUNTIME: "runsc", SANDBOX_DEPLOYMENT_ID: "east" })).toMatchObject({
    deploymentId: "east",
    sandbox: { runtime: "runsc" },
  });
  expect(() => configFromEnv({ ...base, SANDBOX_RUNTIME: "" })).toThrow(/SANDBOX_RUNTIME/);
  expect(() => configFromEnv({ ...base, SANDBOX_DEPLOYMENT_ID: "west=other" })).toThrow(
    /SANDBOX_DEPLOYMENT_ID/,
  );
});

import { describe, expect, it } from "vitest";
import { configFromEnv } from "./config.ts";

const devSecret = "dev-run-token-secret-change-me-0123456789";
const customSecret = "test-only-run-token-secret-that-is-long-enough";

describe("proxy configuration", () => {
  it("requires HTTPS for an authenticated Git upstream", () => {
    const env = { RUN_TOKEN_SECRET: customSecret, GIT_UPSTREAM_TOKEN: "up-token" };
    expect(() => configFromEnv(env)).toThrow("GIT_UPSTREAM must use HTTPS when GIT_UPSTREAM_TOKEN is set");
    expect(configFromEnv({ ...env, GIT_UPSTREAM: "https://github.example" }).gitUpstreamToken).toBe(
      "up-token",
    );
  });

  it("accepts the anonymous HTTP mock and development secret in mock mode", () => {
    expect(configFromEnv({ RUN_TOKEN_SECRET: devSecret })).toMatchObject({
      modelMode: "mock",
      gitUpstream: "http://github-mock:8090",
      gitUpstreamToken: undefined,
    });
  });

  it("requires a replacement for the development run-token secret in live mode", () => {
    const env = { MODEL_MODE: "live", ANTHROPIC_API_KEY: "sk-test" };
    expect(() => configFromEnv({ ...env, RUN_TOKEN_SECRET: devSecret })).toThrow(
      "RUN_TOKEN_SECRET must replace the development default in live model mode",
    );
    expect(configFromEnv({ ...env, RUN_TOKEN_SECRET: customSecret }).modelMode).toBe("live");
  });

  it("requires an HTTPS model endpoint in live mode", () => {
    const env = { MODEL_MODE: "live", ANTHROPIC_API_KEY: "sk-test", RUN_TOKEN_SECRET: customSecret };
    expect(() => configFromEnv({ ...env, ANTHROPIC_BASE_URL: "http://models.example" })).toThrow(
      "ANTHROPIC_BASE_URL must use HTTPS in live model mode",
    );
    expect(configFromEnv({ ...env, ANTHROPIC_BASE_URL: "https://models.example" }).anthropicBaseUrl).toBe(
      "https://models.example",
    );
  });
});

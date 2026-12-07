import { expect, it } from "vitest";
import { loadApiEnv } from "./config.ts";

const requiredEnv = {
  DATABASE_URL: "postgres://unused",
  REDIS_URL: "redis://unused",
  SESSION_SECRET: "s".repeat(40),
  S3_ACCESS_KEY_ID: "unused",
  S3_SECRET_ACCESS_KEY: "unused",
};

it("defaults development login to disabled", () => {
  expect(loadApiEnv(requiredEnv).ENABLE_DEV_LOGIN).toBe(false);
});

it.each(["development", "test"])("allows development login to be enabled under %s", (NODE_ENV) => {
  const env = { ...requiredEnv, NODE_ENV };
  expect(loadApiEnv(env).ENABLE_DEV_LOGIN).toBe(false);
  expect(loadApiEnv({ ...env, ENABLE_DEV_LOGIN: "true" }).ENABLE_DEV_LOGIN).toBe(true);
});

it.each([undefined, "", "production", "staging"])("refuses development login under %j", (NODE_ENV) => {
  const env = { ...requiredEnv, NODE_ENV };
  expect(loadApiEnv(env).ENABLE_DEV_LOGIN).toBe(false);
  expect(() => loadApiEnv({ ...env, ENABLE_DEV_LOGIN: "true" })).toThrow(
    "ENABLE_DEV_LOGIN: requires NODE_ENV=development or NODE_ENV=test",
  );
});

it("requires complete OIDC settings and defaults to RS256 and a secure cookie in production", () => {
  const oidc = {
    OIDC_ISSUER: "https://issuer.example",
    OIDC_AUDIENCE: "cloud-agents",
    OIDC_JWKS_URL: "https://issuer.example/.well-known/jwks.json",
  };
  expect(() => loadApiEnv({ ...requiredEnv, OIDC_ISSUER: oidc.OIDC_ISSUER })).toThrow(/required together/);
  expect(loadApiEnv({ ...requiredEnv, ...oidc, NODE_ENV: "production" })).toMatchObject({
    COOKIE_SECURE: true,
    oidc: { issuer: oidc.OIDC_ISSUER, jwksUrl: oidc.OIDC_JWKS_URL, algorithm: "RS256" },
  });
  expect(() => loadApiEnv({ ...requiredEnv, ...oidc, OIDC_JWKS_URL: "http://issuer.example/keys" })).toThrow(
    /HTTPS/,
  );
  expect(() => loadApiEnv({ ...requiredEnv, ...oidc, OIDC_ALGORITHM: "HS256" })).toThrow(/OIDC_ALGORITHM/);
});

it("parses the model allowlist and rejects unknown catalog ids at startup", () => {
  const env = { ...requiredEnv, NODE_ENV: "development", AGENT_MODEL: "qwen/qwen4-35b-a3b" };
  expect(loadApiEnv(env).agentModels.map(({ id }) => id)).toEqual(["qwen/qwen4-35b-a3b"]);
  expect(
    loadApiEnv({ ...env, AGENT_MODELS: "qwen/qwen4-35b-a3b,openai/gpt-oss-120b" }).agentModels.map(
      ({ id }) => id,
    ),
  ).toEqual(["qwen/qwen4-35b-a3b", "openai/gpt-oss-120b"]);
  expect(() => loadApiEnv({ ...env, AGENT_MODELS: "unknown/model" })).toThrow(/unknown AGENT_MODELS id/);
});

it("preserves a single configured model outside the catalog when AGENT_MODELS is unset", () => {
  const env = loadApiEnv({ ...requiredEnv, NODE_ENV: "development", AGENT_MODEL: "anthropic/claude-future" });
  expect(env.agentModels).toHaveLength(1);
  expect(env.agentModels[0]).toMatchObject({ id: "anthropic/claude-future" });
});

it("validates the trace URL template only when configured", () => {
  const template = "https://traces.example.test/trace/{traceId}";
  expect(loadApiEnv({ ...requiredEnv, TRACE_URL_TEMPLATE: template }).TRACE_URL_TEMPLATE).toBe(template);
  expect(loadApiEnv(requiredEnv).TRACE_URL_TEMPLATE).toBeUndefined();
  for (const invalid of ["ftp://traces.example/{traceId}", "https://traces.example/trace"]) {
    expect(() => loadApiEnv({ ...requiredEnv, TRACE_URL_TEMPLATE: invalid })).toThrow(
      /TRACE_URL_TEMPLATE: must be an http\(s\) URL containing \{traceId\}/,
    );
  }
});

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
  expect(loadApiEnv({ ...requiredEnv, ENABLE_DEV_LOGIN: "true" }).ENABLE_DEV_LOGIN).toBe(true);
});

it("rejects startup configuration with development login enabled in production", () => {
  const production = { ...requiredEnv, NODE_ENV: "production" };
  expect(loadApiEnv(production).ENABLE_DEV_LOGIN).toBe(false);
  expect(() => loadApiEnv({ ...production, ENABLE_DEV_LOGIN: "true" })).toThrow(
    "ENABLE_DEV_LOGIN: cannot be enabled in production",
  );
});

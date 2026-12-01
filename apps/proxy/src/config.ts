import { envs, loadEnv } from "@ca/server-kit";
import { z } from "zod";

const DEV_RUN_TOKEN_SECRET = "dev-run-token-secret-change-me-0123456789";

/** Settings for the proxy and its two upstreams. */
export type ProxyConfig = {
  port: number;
  runTokenSecret: string;
  modelMode: "mock" | "live";
  anthropicApiKey: string | undefined;
  anthropicBaseUrl: string;
  mockDelayMs: number;
  gitUpstream: string;
  gitUpstreamToken: string | undefined;
};

/** Validates proxy settings before the server starts listening. */
export function configFromEnv(env?: NodeJS.ProcessEnv): ProxyConfig {
  const values = loadEnv(
    {
      PORT: envs.port(8080),
      RUN_TOKEN_SECRET: envs.secret(),
      MODEL_MODE: z.enum(["mock", "live"]).default("mock"),
      ANTHROPIC_API_KEY: z.string().optional(),
      ANTHROPIC_BASE_URL: envs.url().default("https://api.anthropic.com"),
      MOCK_DELAY_MS: envs.int(15).refine((delay) => delay >= 0, "must be non-negative"),
      GIT_UPSTREAM: envs.url().default("http://github-mock:8090"),
      GIT_UPSTREAM_TOKEN: z.string().optional(),
    },
    env,
  );
  if (values.MODEL_MODE === "live") {
    if (values.RUN_TOKEN_SECRET === DEV_RUN_TOKEN_SECRET) {
      throw new Error("RUN_TOKEN_SECRET must replace the development default in live model mode");
    }
    if (!values.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is required in live model mode");
    if (new URL(values.ANTHROPIC_BASE_URL).protocol !== "https:") {
      throw new Error("ANTHROPIC_BASE_URL must use HTTPS in live model mode");
    }
  }
  if (values.GIT_UPSTREAM_TOKEN && new URL(values.GIT_UPSTREAM).protocol !== "https:") {
    throw new Error("GIT_UPSTREAM must use HTTPS when GIT_UPSTREAM_TOKEN is set");
  }
  return {
    port: values.PORT,
    runTokenSecret: values.RUN_TOKEN_SECRET,
    modelMode: values.MODEL_MODE,
    anthropicApiKey: values.ANTHROPIC_API_KEY,
    anthropicBaseUrl: values.ANTHROPIC_BASE_URL.replace(/\/+$/, ""),
    mockDelayMs: values.MOCK_DELAY_MS,
    gitUpstream: values.GIT_UPSTREAM.replace(/\/+$/, ""),
    gitUpstreamToken: values.GIT_UPSTREAM_TOKEN,
  };
}

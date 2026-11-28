import { envs, loadEnv } from "@ca/server-kit";
import { z } from "zod";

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
  if (values.MODEL_MODE === "live" && !values.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is required in live model mode");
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

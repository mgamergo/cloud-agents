import type { Pool } from "@ca/db";
import { checkDevLogin, envs, type Logger, loadEnv, S3BlobStore } from "@ca/server-kit";
import { z } from "zod";
import { Finalizer } from "./finalizer.ts";
import { appCredential, Github, MOCK_APP_CREDENTIAL } from "./github.ts";
import type { OrchestratorMetrics } from "./metrics.ts";

const httpUrl = z
  .url({ protocol: /^https?$/ })
  .refine((raw) => {
    const url = new URL(raw);
    return !(url.username || url.password || url.search || url.hash);
  })
  .transform((value) => value.replace(/\/+$/, ""));

export function finalizerFromEnv(
  pool: Pool,
  log: Logger,
  defaultModel?: string,
  metrics?: OrchestratorMetrics,
): Finalizer {
  const env = loadEnv({
    NODE_ENV: z.string().optional(),
    ENABLE_DEV_LOGIN: envs.bool(false),
    GITHUB_MODE: z.enum(["mock", "live"]).default("mock"),
    GITHUB_MOCK_URL: httpUrl.default("http://github-mock:8090"),
    WEB_URL: httpUrl.default("http://127.0.0.1:8000"),
    S3_ENDPOINT: z.string().optional(),
    S3_REGION: z.string().default("us-east-1"),
    S3_BUCKET: z.string().default("cloud-agents"),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
  });
  checkDevLogin(env);
  const mock = env.GITHUB_MODE === "mock";
  const credential = mock ? () => MOCK_APP_CREDENTIAL : liveCredential();
  const github = new Github({
    apiUrl: mock ? env.GITHUB_MOCK_URL : "https://api.github.com",
    gitUrl: mock ? env.GITHUB_MOCK_URL : "https://github.com",
    credential,
  });
  const blobs = new S3BlobStore({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  });
  return new Finalizer({
    pool,
    log,
    blobs,
    github,
    webUrl: env.WEB_URL,
    enableDevLogin: env.ENABLE_DEV_LOGIN,
    defaultModel,
    ...(metrics ? { metrics } : {}),
  });
}

function liveCredential(): () => string {
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = loadEnv({
    GITHUB_APP_ID: z.string().regex(/^[1-9]\d*$/),
    GITHUB_APP_PRIVATE_KEY: z.string().min(1),
  });
  return appCredential(GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY);
}

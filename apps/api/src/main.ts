import { createPool, migrate } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  createRedis,
  initTelemetry,
  onShutdown,
  S3BlobStore,
} from "@ca/server-kit";
import { buildApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";

const env = loadApiEnv();

const telemetry = initTelemetry({ service: "api" });
const log = createLogger("api");
const pool = createPool(env.DATABASE_URL, {
  application: "api",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const shutdown = onShutdown(log);
shutdown.add(() => telemetry.shutdown());
shutdown.add(() => pool.end());
await migrate(pool);
if (shutdown.stopping) process.exit(0);
const redis = createRedis(env.REDIS_URL, "api");
shutdown.add(() => {
  redis.disconnect();
});
const blobs = new S3BlobStore({
  endpoint: env.S3_ENDPOINT,
  publicEndpoint: env.S3_PUBLIC_ENDPOINT,
  region: env.S3_REGION,
  bucket: env.S3_BUCKET,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
});
await blobs.ensureBucket();
if (shutdown.stopping) process.exit(0);
const metrics = createMetricsRegistry("api", { collectDefaults: true });
metrics.registerPool(pool, "api");
const app = await buildApp({
  pool,
  databaseUrl: env.DATABASE_URL,
  redis,
  tailerRedis: createRedis(env.REDIS_URL, "api-tailer"),
  blobs,
  log,
  metrics,
  config: {
    sessionSecret: env.SESSION_SECRET,
    cookieSecure: env.COOKIE_SECURE,
    enableDevLogin: env.ENABLE_DEV_LOGIN,
    agentModel: env.AGENT_MODEL,
    agentModels: env.agentModels,
    devRepos: env.DEV_REPOS,
    oidc: env.oidc,
    writesPerMinute: env.API_WRITES_PER_MINUTE,
    ssePerOwner: env.API_SSE_PER_OWNER,
    traceUrlTemplate: env.TRACE_URL_TEMPLATE,
  },
});
shutdown.add(() => app.close());
if (!shutdown.stopping) await app.listen({ port: env.PORT, host: "0.0.0.0" });

import { createPool } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  createRedis,
  envs,
  initTelemetry,
  loadEnv,
  onShutdown,
  S3BlobStore,
} from "@ca/server-kit";
import { z } from "zod";
import { createGateway } from "./gateway.ts";

const env = loadEnv({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RUN_TOKEN_SECRET: envs.secret(),
  PORT: envs.port(8080),
  S3_ENDPOINT: z.string().optional(),
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("cloud-agents"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  ADMIN_TOKEN: z.string().optional(),
});

const log = createLogger("gateway");
const telemetry = initTelemetry({ service: "gateway" });
const metrics = createMetricsRegistry("gateway", { collectDefaults: true });
const pool = createPool(env.DATABASE_URL, {
  application: "gateway",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const redis = createRedis(env.REDIS_URL, "gateway");
const shutdown = onShutdown(log);
shutdown.add(() => telemetry.shutdown());
shutdown.add(() => pool.end());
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
metrics.registerPool(pool, "gateway");
if (shutdown.stopping) process.exit(0);
const gateway = await createGateway({
  pool,
  databaseUrl: env.DATABASE_URL,
  redis,
  blobs,
  log,
  tokenSecret: env.RUN_TOKEN_SECRET,
  metrics,
  adminToken: env.ADMIN_TOKEN || undefined,
});
shutdown.add(() => gateway.close());
if (!shutdown.stopping) {
  const port = await gateway.listen(env.PORT);
  log.info({ port }, "gateway listening");
}

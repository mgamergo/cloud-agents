import { createPool, migrate } from "@ca/db";
import { createLogger, createRedis, onShutdown, S3BlobStore } from "@ca/server-kit";
import { buildApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";

const env = loadApiEnv();

const log = createLogger("api");
const pool = createPool(env.DATABASE_URL, {
  application: "api",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
await migrate(pool);
const redis = createRedis(env.REDIS_URL, "api");
const blobs = new S3BlobStore({
  endpoint: env.S3_ENDPOINT,
  publicEndpoint: env.S3_PUBLIC_ENDPOINT,
  region: env.S3_REGION,
  bucket: env.S3_BUCKET,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
});
await blobs.ensureBucket();
const app = await buildApp({
  pool,
  databaseUrl: env.DATABASE_URL,
  redis,
  tailerRedis: createRedis(env.REDIS_URL, "api-tailer"),
  blobs,
  log,
  config: {
    sessionSecret: env.SESSION_SECRET,
    cookieSecure: env.COOKIE_SECURE,
    enableDevLogin: env.ENABLE_DEV_LOGIN,
    devRepos: env.DEV_REPOS,
  },
});
await app.listen({ port: env.PORT, host: "0.0.0.0" });
onShutdown(log).add(async () => {
  await app.close();
  redis.disconnect();
  await pool.end();
});

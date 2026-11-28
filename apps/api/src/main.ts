import { BranchName, RepoFullName } from "@ca/contracts";
import { createPool, migrate } from "@ca/db";
import { createLogger, createRedis, envs, loadEnv, onShutdown, S3BlobStore } from "@ca/server-kit";
import { z } from "zod";
import { buildApp } from "./app.ts";

const devRepos = z
  .string()
  .default("acme/sample-repo:1:main")
  .transform((value) => value.split(",").map((repo) => repo.split(":")))
  .pipe(
    z.array(
      z.tuple([
        RepoFullName,
        z
          .string()
          .regex(/^[0-9]+$/)
          .pipe(z.coerce.number<string>().int().positive()),
        BranchName,
      ]),
    ),
  )
  .transform((repos) =>
    repos.map(([fullName, installationId, defaultBranch]) => ({ fullName, installationId, defaultBranch })),
  );

const env = loadEnv({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  SESSION_SECRET: envs.secret(),
  PORT: envs.port(3001),
  COOKIE_SECURE: envs.bool(false),
  DEV_REPOS: devRepos,
  S3_ENDPOINT: z.string().optional(),
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("cloud-agents"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});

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
  config: { sessionSecret: env.SESSION_SECRET, cookieSecure: env.COOKIE_SECURE, devRepos: env.DEV_REPOS },
});
await app.listen({ port: env.PORT, host: "0.0.0.0" });
onShutdown(log).add(async () => {
  await app.close();
  redis.disconnect();
  await pool.end();
});

import { BranchName, RepoFullName } from "@ca/contracts";
import { envs, loadEnv } from "@ca/server-kit";
import { z } from "zod";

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

const apiEnv = {
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  SESSION_SECRET: envs.secret(),
  PORT: envs.port(3001),
  NODE_ENV: z.string().optional(),
  ENABLE_DEV_LOGIN: envs.bool(false),
  COOKIE_SECURE: envs.bool(false),
  DEV_REPOS: devRepos,
  S3_ENDPOINT: z.string().optional(),
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("cloud-agents"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
};

export function loadApiEnv(source: NodeJS.ProcessEnv = process.env) {
  const env = loadEnv(apiEnv, source);
  if (env.NODE_ENV === "production" && env.ENABLE_DEV_LOGIN) {
    throw new Error("invalid environment:\n  ENABLE_DEV_LOGIN: cannot be enabled in production");
  }
  return env;
}

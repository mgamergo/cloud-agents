import {
  AgentModel,
  BranchName,
  DEFAULT_AGENT_MODEL,
  modelCatalogEntry,
  parseModelAllowlist,
  RepoFullName,
} from "@ca/contracts";
import { checkDevLogin, envs, loadEnv } from "@ca/server-kit";
import { z } from "zod";
import { DEFAULT_SSE_PER_OWNER, DEFAULT_WRITES_PER_MINUTE } from "./limits.ts";
import type { OidcConfig } from "./oidc.ts";

const optionalSetting = z
  .string()
  .optional()
  .transform((value) => value || undefined);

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
  OIDC_ISSUER: optionalSetting,
  OIDC_AUDIENCE: optionalSetting,
  OIDC_JWKS_URL: optionalSetting,
  OIDC_ALGORITHM: z.enum(["RS256", "ES256", "PS256"]).default("RS256"),
  OIDC_AUTHORIZED_PARTY: optionalSetting,
  TRACE_URL_TEMPLATE: optionalSetting,
  API_WRITES_PER_MINUTE: envs.int(DEFAULT_WRITES_PER_MINUTE).pipe(z.number().int().positive()),
  API_SSE_PER_OWNER: envs.int(DEFAULT_SSE_PER_OWNER).pipe(z.number().int().positive()),
  DEV_REPOS: devRepos,
  AGENT_MODEL: AgentModel,
  AGENT_MODELS: optionalSetting,
  S3_ENDPOINT: z.string().optional(),
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("cloud-agents"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
};

const readEnv = (source: NodeJS.ProcessEnv) => loadEnv(apiEnv, source);

export function loadApiEnv(source: NodeJS.ProcessEnv = process.env) {
  const env = readEnv(source);
  checkDevLogin(env);
  const production = env.NODE_ENV === "production";
  const cookieSecure = source.COOKIE_SECURE === undefined ? production : env.COOKIE_SECURE;
  const oidc = oidcConfig(env, production);
  if (
    env.TRACE_URL_TEMPLATE &&
    ((!env.TRACE_URL_TEMPLATE.startsWith("http://") && !env.TRACE_URL_TEMPLATE.startsWith("https://")) ||
      !env.TRACE_URL_TEMPLATE.includes("{traceId}"))
  ) {
    throw new Error(
      "invalid environment:\n  TRACE_URL_TEMPLATE: must be an http(s) URL containing {traceId}",
    );
  }
  if (oidc && env.SESSION_SECRET === "dev-session-secret-change-me-0123456789") {
    throw new Error("invalid environment:\n  SESSION_SECRET: replace the development default to enable OIDC");
  }
  if (oidc && production && !cookieSecure) {
    throw new Error("invalid environment:\n  COOKIE_SECURE: must be enabled for OIDC in production");
  }
  let agentModelIds: string[];
  try {
    agentModelIds = parseModelAllowlist(env.AGENT_MODELS, env.AGENT_MODEL);
  } catch (err) {
    throw new Error(`invalid environment:\n  AGENT_MODELS: ${(err as Error).message}`);
  }
  const agentModels = agentModelIds.map((id) => {
    const model = modelCatalogEntry(id);
    if (model) return model;
    // Backwards-compatible single-model deployments may configure a newer Claude before it enters
    // the built-in catalog. Explicit AGENT_MODELS entries were already rejected above.
    const fallback = modelCatalogEntry(DEFAULT_AGENT_MODEL);
    if (!fallback) throw new Error("default model is missing from the model catalog");
    return { ...fallback, id, label: id, blurb: "Configured deployment model" };
  });
  return { ...env, COOKIE_SECURE: cookieSecure, oidc, agentModels };
}

function oidcConfig(env: ReturnType<typeof readEnv>, production: boolean): OidcConfig | undefined {
  const {
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: audience,
    OIDC_JWKS_URL: jwksUrl,
    OIDC_ALGORITHM: algorithm,
    OIDC_AUTHORIZED_PARTY: authorizedParty,
  } = env;
  if (!issuer && !audience && !jwksUrl && !authorizedParty) return;
  if (!issuer || !audience || !jwksUrl) {
    throw new Error(
      "invalid environment:\n  OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_JWKS_URL are required together",
    );
  }
  for (const [name, value] of [
    ["OIDC_ISSUER", issuer],
    ["OIDC_JWKS_URL", jwksUrl],
  ] as const) {
    const url = URL.parse(value);
    const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      !url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.protocol !== "https:" && !(!production && loopback && url.protocol === "http:"))
    ) {
      throw new Error(
        `invalid environment:\n  ${name}: must be an HTTPS URL (HTTP loopback is allowed outside production)`,
      );
    }
  }
  return { issuer, audience, jwksUrl, algorithm, authorizedParty };
}

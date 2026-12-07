import type { ModelCatalogEntry } from "@ca/contracts";
import type { Pool } from "@ca/db";
import {
  type BlobStore,
  createMetricsRegistry,
  evaluateReadiness,
  type Logger,
  type MetricsRegistry,
  type Redis,
} from "@ca/server-kit";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { authenticatedUser, requireUser } from "./auth.ts";
import { sendError } from "./errors.ts";
import {
  DEFAULT_SSE_PER_OWNER,
  DEFAULT_WRITES_PER_MINUTE,
  refuseLimitedWrite,
  writeLimiter,
} from "./limits.ts";
import { StatusBus } from "./live/status-bus.ts";
import { RunTailer } from "./live/tailer.ts";
import { createApiMetrics, instrumentHttpRequests } from "./metrics.ts";
import type { OidcConfig } from "./oidc.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerRunRoutes } from "./routes/runs.ts";
import { registerStreamRoutes } from "./routes/stream.ts";
import { registerTaskRoutes } from "./routes/tasks.ts";

/** Configuration for sessions, repository metadata, and per-owner budgets. */
export type ApiConfig = {
  sessionSecret: string;
  cookieSecure: boolean;
  oidc?: OidcConfig | undefined;
  writesPerMinute?: number;
  ssePerOwner?: number;
  enableDevLogin: boolean;
  agentModel?: string;
  agentModels?: readonly ModelCatalogEntry[];
  devRepos: { fullName: string; installationId: number; defaultBranch: string }[];
  traceUrlTemplate?: string;
};

/** Infrastructure used by the API and supplied by its entry point or test harness. */
export type ApiDeps = {
  pool: Pool;
  databaseUrl: string;
  redis: Redis;
  tailerRedis: Redis;
  blobs: BlobStore;
  log: Logger;
  config: ApiConfig;
  metrics?: MetricsRegistry;
};

/** Builds the Fastify app without listening, so tests can use app.inject(). */
export async function buildApp(deps: ApiDeps): Promise<FastifyInstance> {
  const loggerInstance: FastifyBaseLogger = deps.log;
  const app = Fastify({
    loggerInstance,
    frameworkErrors(err, request, reply) {
      if (err.code === "FST_ERR_BAD_URL" || err.code === "FST_ERR_MAX_PARAM_LENGTH") {
        return sendError(reply, "invalid_request", "invalid request URL");
      }
      request.log.error({ err }, "API request failed");
      return sendError(reply, "internal", "internal error");
    },
  });
  app.register(cookie);
  app.decorateRequest("user", null);

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ZodError) {
      const issues = err.issues.map(({ path, message }) =>
        path.length ? `${path.join(".")}: ${message}` : message,
      );
      return sendError(reply, "invalid_request", issues.join(". "));
    }
    // Fastify's own client errors (malformed JSON, oversized body, wrong content type) carry a 4xx status.
    if (
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      typeof err.statusCode === "number"
    ) {
      if (err.statusCode >= 400 && err.statusCode < 500) {
        const message = err instanceof Error ? err.message : "invalid request";
        return sendError(reply, "invalid_request", message);
      }
    }
    request.log.error({ err }, "API request failed");
    return sendError(reply, "internal", "internal error");
  });
  app.setNotFoundHandler((_request, reply) => sendError(reply, "not_found", "route not found"));

  const metricsRegistry = deps.metrics ?? createMetricsRegistry("api");
  const tailer = new RunTailer(deps.tailerRedis, deps.log);
  const bus = new StatusBus(deps.databaseUrl, deps.log);
  const metrics = createApiMetrics(metricsRegistry, { watchedRunCount: () => tailer.watchedRunCount });
  bus.onReconnect(() => metrics.statusBusReconnects.inc());
  app.addHook("onClose", async () => {
    await tailer.stop();
    await bus.stop();
  });

  instrumentHttpRequests(app, metrics);

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_request, reply) => {
    const readiness = await evaluateReadiness([
      { name: "postgres", check: () => deps.pool.query("SELECT 1").then(() => true) },
      { name: "redis", check: async () => (await deps.redis.ping()) === "PONG" },
      { name: "statusBus", check: () => bus.isSubscribed },
    ]);
    return reply.code(readiness.ok ? 200 : 503).send(readiness);
  });
  app.get("/metrics", async (_request, reply) =>
    reply.type(metricsRegistry.contentType).send(await metricsRegistry.metrics()),
  );

  const limitWrite = writeLimiter(deps.config.writesPerMinute ?? DEFAULT_WRITES_PER_MINUTE);
  registerAuthRoutes(app, deps.config, limitWrite, metrics);
  app.register(async (protectedApp) => {
    protectedApp.addHook("onRequest", requireUser(deps.config.sessionSecret));
    protectedApp.addHook("onRequest", async (request, reply) => {
      if (request.method === "POST" && request.routeOptions.url === "/v1/runs/:id/cancel") return;
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
        return refuseLimitedWrite(reply, limitWrite, authenticatedUser(request).id, () =>
          metrics.rateLimited.inc({ kind: "write" }),
        );
      }
    });
    registerTaskRoutes(protectedApp, deps);
    registerRunRoutes(protectedApp, deps, metrics);
    registerStreamRoutes(protectedApp, {
      pool: deps.pool,
      tailer,
      bus,
      perOwner: deps.config.ssePerOwner ?? DEFAULT_SSE_PER_OWNER,
      metrics,
    });
  });
  await app.ready();
  await bus.start();
  tailer.start();
  return app;
}

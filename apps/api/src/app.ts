import type { Pool } from "@ca/db";
import type { BlobStore, Logger, Redis } from "@ca/server-kit";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { requireUser } from "./auth.ts";
import { sendError } from "./errors.ts";
import { StatusBus } from "./live/status-bus.ts";
import { RunTailer } from "./live/tailer.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerRunRoutes } from "./routes/runs.ts";
import { registerStreamRoutes } from "./routes/stream.ts";
import { registerTaskRoutes } from "./routes/tasks.ts";

/** Configuration for sessions and the development repository allowlist. */
export type ApiConfig = {
  sessionSecret: string;
  cookieSecure: boolean;
  enableDevLogin: boolean;
  devRepos: { fullName: string; installationId: number; defaultBranch: string }[];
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
  app.get("/healthz", async () => ({ ok: true }));

  const tailer = new RunTailer(deps.tailerRedis, deps.log);
  const bus = new StatusBus(deps.databaseUrl, deps.log);
  app.addHook("onClose", async () => {
    await tailer.stop();
    await bus.stop();
  });
  registerAuthRoutes(app, deps.config);
  app.register(async (protectedApp) => {
    protectedApp.addHook("preHandler", requireUser(deps.config.sessionSecret));
    registerTaskRoutes(protectedApp, deps);
    registerRunRoutes(protectedApp, deps);
    registerStreamRoutes(protectedApp, { pool: deps.pool, tailer, bus });
  });
  await app.ready();
  await bus.start();
  tailer.start();
  return app;
}

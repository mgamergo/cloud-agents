import { type CancelResult, DEFAULT_AGENT_MODEL } from "@ca/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { authenticatedUser } from "../auth.ts";
import { sendError } from "../errors.ts";
import type { ApiMetrics } from "../metrics.ts";
import { cancelRun, eventsPage, getOwnedRun, retryRun } from "../queries.ts";
import { toRunView } from "../views.ts";

const RunParams = z.object({ id: z.uuid() });
const EventQuery = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

/** Registers the run, cancellation, event history, and diff routes in an authenticated scope. */
export function registerRunRoutes(
  app: FastifyInstance,
  { pool, blobs, config }: ApiDeps,
  metrics?: ApiMetrics,
): void {
  app.get("/v1/runs/:id", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const run = await getOwnedRun(pool, ownerId, id);
    if (!run) return sendError(reply, "not_found", "run not found");
    return toRunView(run, config.agentModel ?? DEFAULT_AGENT_MODEL);
  });

  app.post("/v1/runs/:id/cancel", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const result = await cancelRun(pool, ownerId, id);
    if (result.kind === "not_found") return sendError(reply, "not_found", "run not found");
    if (result.kind === "conflict") return sendError(reply, "conflict", result.message);
    if (result.transitioned && result.status === "CANCELLED") {
      metrics?.runsTerminal.inc({ status: "CANCELLED", error_code: "none" });
    }
    return reply.code(202).send({ status: result.status } satisfies CancelResult);
  });

  app.post("/v1/runs/:id/retry", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const result = await retryRun(pool, ownerId, id, config.enableDevLogin);
    if (result.kind === "repo_not_allowed")
      return sendError(reply, "repo_not_allowed", "this repository is not available");
    if (result.kind === "not_found") return sendError(reply, "not_found", "run not found");
    if (result.kind === "conflict") return sendError(reply, "conflict", result.message);
    return reply.code(201).send({ runId: result.runId, runIds: result.runIds });
  });

  app.get("/v1/runs/:id/events", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const { after, limit } = EventQuery.parse(request.query);
    const page = await eventsPage(pool, ownerId, id, after, limit);
    if (!page) return sendError(reply, "not_found", "run not found");
    return page;
  });

  app.get("/v1/runs/:id/diff", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const run = await getOwnedRun(pool, ownerId, id);
    if (!run) return sendError(reply, "not_found", "run not found");
    const diff = run.diffObjectKey ? await blobs.get(run.diffObjectKey) : null;
    if (diff === null) return sendError(reply, "not_found", "this run has no diff");
    return reply.type("text/x-diff; charset=utf-8").send(diff);
  });
}

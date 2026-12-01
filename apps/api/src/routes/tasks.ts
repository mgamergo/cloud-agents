import { CreateTaskBody, type RepoList, type RetryResult } from "@ca/contracts";
import { hasDevRepoAccess, listRepoGrants } from "@ca/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiDeps } from "../app.ts";
import { authenticatedUser } from "../auth.ts";
import { sendError } from "../errors.ts";
import { createTask, getTask, listTasks, retryTask } from "../queries.ts";

const TaskParams = z.object({ id: z.uuid() });
const TaskQuery = z.object({
  cursor: z.uuid().nullable().default(null),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const TaskHeaders = z.object({ "idempotency-key": z.uuid() });
const TaskBody = CreateTaskBody.refine(({ prompt }) => !prompt.includes("\0"), {
  path: ["prompt"],
  message: "must not contain a NUL character",
});

/** Registers the repository and task routes in an authenticated scope. */
export function registerTaskRoutes(app: FastifyInstance, { pool, config }: ApiDeps): void {
  app.get("/v1/repos", async (request): Promise<RepoList> => {
    const { id } = authenticatedUser(request);
    const grants = hasDevRepoAccess(id, config.enableDevLogin) ? null : await listRepoGrants(pool, id);
    const allowed = config.devRepos.filter(
      ({ fullName, installationId }) =>
        grants === null ||
        grants.some((grant) => grant.repo === fullName && grant.installationId === String(installationId)),
    );
    return { items: allowed.map(({ fullName, defaultBranch }) => ({ fullName, defaultBranch })) };
  });

  app.post("/v1/tasks", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { "idempotency-key": idempotencyKey } = TaskHeaders.parse(request.headers);
    const body = TaskBody.parse(request.body);
    const repo = config.devRepos.find(({ fullName }) => fullName === body.repo);
    if (!repo) return sendError(reply, "repo_not_allowed", "this repository is not available");
    const result = await createTask(
      pool,
      {
        ...body,
        ownerId,
        installationId: repo.installationId,
        idempotencyKey,
      },
      config.enableDevLogin,
    );
    if (!result) return sendError(reply, "repo_not_allowed", "this repository is not available");
    return reply.code(result.replay ? 200 : 201).send(result);
  });

  app.get("/v1/tasks", async (request) => {
    const { id: ownerId } = authenticatedUser(request);
    const { cursor, limit } = TaskQuery.parse(request.query);
    return listTasks(pool, ownerId, cursor, limit);
  });

  app.get("/v1/tasks/:id", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = TaskParams.parse(request.params);
    const task = await getTask(pool, ownerId, id);
    if (!task) return sendError(reply, "not_found", "task not found");
    return task;
  });

  app.post("/v1/tasks/:id/retry", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = TaskParams.parse(request.params);
    const result = await retryTask(pool, ownerId, id, config.enableDevLogin);
    if (result.kind === "repo_not_allowed")
      return sendError(reply, "repo_not_allowed", "this repository is not available");
    if (result.kind === "not_found") return sendError(reply, "not_found", "task not found");
    if (result.kind === "conflict") return sendError(reply, "conflict", result.message);
    return reply.code(201).send({ runId: result.runId } satisfies RetryResult);
  });
}

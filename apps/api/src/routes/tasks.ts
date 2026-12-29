import {
  CreateTaskBody,
  DEFAULT_AGENT_MODEL,
  type ModelList,
  modelCatalogEntry,
  type RepoList,
  type RetryResult,
  RetryTaskBody,
} from "@ca/contracts";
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

/** Registers the repository, model, and task routes in an authenticated scope. */
export function registerTaskRoutes(app: FastifyInstance, { pool, config }: ApiDeps): void {
  const defaultEntry = modelCatalogEntry(config.agentModel ?? DEFAULT_AGENT_MODEL);
  const catalog = config.agentModels ?? (defaultEntry ? [defaultEntry] : []);
  const defaultModel = config.agentModel ?? DEFAULT_AGENT_MODEL;
  const allowedModels = new Set(catalog.map(({ id }) => id));
  const modelAllowed = (model: string | undefined) => model === undefined || allowedModels.has(model);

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

  app.get("/v1/models", async (): Promise<ModelList> => {
    return {
      items: catalog.map((model) => ({ ...model, isDefault: model.id === defaultModel })),
      configuredDefault: defaultModel,
    };
  });

  app.post("/v1/tasks", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { "idempotency-key": idempotencyKey } = TaskHeaders.parse(request.headers);
    const body = TaskBody.parse(request.body);
    if (!modelAllowed(body.model)) {
      return sendError(reply, "invalid_request", "model: this model is not enabled");
    }
    const repo = config.devRepos.find(({ fullName }) => fullName === body.repo);
    if (!repo) return sendError(reply, "repo_not_allowed", "this repository is not available");
    const result = await createTask(
      pool,
      {
        ...body,
        ownerId,
        installationId: repo.installationId,
        idempotencyKey,
        defaultModel,
      },
      config.enableDevLogin,
    );
    if (!result) return sendError(reply, "repo_not_allowed", "this repository is not available");
    return reply.code(result.replay ? 200 : 201).send(result);
  });

  app.get("/v1/tasks", async (request) => {
    const { id: ownerId } = authenticatedUser(request);
    const { cursor, limit } = TaskQuery.parse(request.query);
    return listTasks(pool, ownerId, cursor, limit, defaultModel);
  });

  app.get("/v1/tasks/:id", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = TaskParams.parse(request.params);
    const task = await getTask(pool, ownerId, id, defaultModel);
    if (!task) return sendError(reply, "not_found", "task not found");
    return task;
  });

  app.post("/v1/tasks/:id/retry", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = TaskParams.parse(request.params);
    const { model } = RetryTaskBody.parse(request.body ?? {});
    if (!modelAllowed(model)) {
      return sendError(reply, "invalid_request", "model: this model is not enabled");
    }
    const result = await retryTask(
      pool,
      { ownerId, taskId: id, ...(model ? { model } : {}) },
      config.enableDevLogin,
    );
    if (result.kind === "repo_not_allowed")
      return sendError(reply, "repo_not_allowed", "this repository is not available");
    if (result.kind === "not_found") return sendError(reply, "not_found", "task not found");
    if (result.kind === "conflict") return sendError(reply, "conflict", result.message);
    return reply.code(201).send({ runId: result.runId } satisfies RetryResult);
  });
}

import type { ApiError } from "@ca/contracts";
import type { FastifyReply } from "fastify";

const statuses = {
  invalid_request: 400,
  unauthorized: 401,
  repo_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
  auth_unavailable: 503,
};

/** Sends a contract error with the HTTP status for its code. */
export function sendError(reply: FastifyReply, error: keyof typeof statuses, message: string): FastifyReply {
  return reply.code(statuses[error]).send({ error, message } satisfies ApiError);
}

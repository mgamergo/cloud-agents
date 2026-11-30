import { DevLoginBody, type Me } from "@ca/contracts";
import type { CookieSerializeOptions } from "@fastify/cookie";
import type { FastifyInstance } from "fastify";
import type { ApiConfig } from "../app.ts";
import { authenticatedUser, requireUser, SESSION_COOKIE, SESSION_MAX_AGE, signSession } from "../auth.ts";

/** Registers development login, logout, and current-user routes. */
export function registerAuthRoutes(
  app: FastifyInstance,
  { sessionSecret, cookieSecure, enableDevLogin }: ApiConfig,
): void {
  const cookieOptions: CookieSerializeOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: cookieSecure,
  };

  if (enableDevLogin) {
    app.post("/v1/auth/dev-login", async (request, reply) => {
      const { name } = DevLoginBody.parse(request.body);
      // Case variants identify the same person. Encoding preserves distinct spaces and hyphens.
      const user: Me = { id: `dev:${encodeURIComponent(name.toLowerCase())}`, name };
      const token = await signSession(sessionSecret, user);
      return reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_MAX_AGE }).send(user);
    });
  }

  app.post("/v1/auth/logout", async (_request, reply) => {
    return reply.clearCookie(SESSION_COOKIE, cookieOptions).code(204).send();
  });

  app.get("/v1/me", { preHandler: requireUser(sessionSecret) }, async (request): Promise<Me> => {
    const { id, name } = authenticatedUser(request);
    return { id, name };
  });
}

import { DevLoginBody, type Me, type PublicConfig } from "@ca/contracts";
import type { CookieSerializeOptions } from "@fastify/cookie";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ApiConfig } from "../app.ts";
import { authenticatedUser, requireUser, SESSION_COOKIE, SESSION_MAX_AGE, signSession } from "../auth.ts";
import { sendError } from "../errors.ts";
import { refuseLimitedWrite, type WriteLimiter } from "../limits.ts";
import type { ApiMetrics } from "../metrics.ts";
import { oidcVerifier } from "../oidc.ts";

/** Registers sign-in, logout, and current-user routes. */
export function registerAuthRoutes(
  app: FastifyInstance,
  { sessionSecret, cookieSecure, enableDevLogin, oidc, traceUrlTemplate }: ApiConfig,
  limitWrite?: WriteLimiter,
  metrics?: ApiMetrics,
): void {
  const cookieOptions: CookieSerializeOptions = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: cookieSecure,
  };

  async function login(reply: FastifyReply, user: Me) {
    if (
      limitWrite &&
      refuseLimitedWrite(reply, limitWrite, user.id, () => metrics?.rateLimited.inc({ kind: "write" }))
    ) {
      return reply;
    }
    const token = await signSession(sessionSecret, user);
    return reply
      .header("Cache-Control", "no-store")
      .setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_MAX_AGE })
      .send(user);
  }

  app.get(
    "/v1/config",
    async (): Promise<PublicConfig> => ({
      devLoginEnabled: enableDevLogin,
      traceUrlTemplate: traceUrlTemplate ?? null,
    }),
  );

  if (oidc) {
    const verify = oidcVerifier(oidc);
    app.post("/v1/auth/oidc", async (request, reply) => {
      const token = /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(request.headers.authorization ?? "")?.[1];
      const secFetchSite = request.headers["sec-fetch-site"];
      if (!token || (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none")) {
        return sendError(reply, "unauthorized", "a same-origin bearer token is required");
      }
      let user: Me | null;
      try {
        user = await verify(token);
      } catch {
        request.log.warn("identity provider key verification is unavailable");
        return sendError(
          reply.header("Retry-After", 5),
          "auth_unavailable",
          "identity provider is unavailable",
        );
      }
      if (!user) return sendError(reply, "unauthorized", "invalid identity token");
      return login(reply, user);
    });
  }

  if (enableDevLogin) {
    app.post("/v1/auth/dev-login", async (request, reply) => {
      const { name } = DevLoginBody.parse(request.body);
      // Case variants identify the same person. Encoding preserves distinct spaces and hyphens.
      const user: Me = { id: `dev:${encodeURIComponent(name.toLowerCase())}`, name };
      return login(reply, user);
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

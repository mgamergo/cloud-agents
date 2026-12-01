import type { FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { errors, jwtVerify, SignJWT } from "jose";
import { sendError } from "./errors.ts";

/** Identity exposed to authenticated routes. */
export type User = { id: string; name: string };
type SessionUser = User & { expiresAt: number };

/** Cookie that carries the session JWT. */
export const SESSION_COOKIE = "ca_session";

/** Session and cookie lifetime in seconds. */
export const SESSION_MAX_AGE = 7 * 24 * 3600;

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const encoder = new TextEncoder();

/** Signs an identity for use in a session cookie. */
export async function signSession(secret: string, user: User): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ name: user.name })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt(now)
    .setExpirationTime(now + SESSION_MAX_AGE)
    .sign(encoder.encode(secret));
}

/** Returns the identity from a valid, unexpired session. */
export async function verifySession(secret: string, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, encoder.encode(secret), {
      algorithms: ["HS256"],
      requiredClaims: ["sub", "name", "iat", "exp"],
    });
    const { sub: id, name, exp } = payload;
    if (typeof id !== "string" || id.length === 0 || typeof name !== "string" || typeof exp !== "number")
      return null;
    return { id, name, expiresAt: exp * 1000 };
  } catch (err) {
    if (err instanceof errors.JOSEError) return null;
    throw err;
  }
}

/** Requires a valid session and populates the request identity. */
export function requireUser(secret: string): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    const user = await verifySession(secret, request.cookies[SESSION_COOKIE]);
    if (!user) return sendError(reply, "unauthorized", "a valid session is required");
    request.user = user;
  };
}

/** Reads the identity after the authentication hook has succeeded. */
export function authenticatedUser(request: FastifyRequest): SessionUser {
  if (!request.user) throw new Error("authentication hook did not set a user");
  return request.user;
}

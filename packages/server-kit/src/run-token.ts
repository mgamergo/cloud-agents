import { errors, jwtVerify, SignJWT } from "jose";

/**
 * The per-run token is the only credential a sandbox holds. It is a short-lived HS256 JWT whose subject
 * is one run id, so it can only ever speak for that run. The orchestrator signs it; the gateway and the
 * proxy verify it, and also check in Postgres that the run is still active (a token for a finished run
 * is useless even before it expires).
 */
const ISSUER = "cloud-agents";
const AUDIENCE = "sandbox";

export type RunTokenClaims = { runId: string; expiresAt: Date };

export class RunTokenError extends Error {}

function key(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function signRunToken(secret: string, runId: string, expiresAt: Date): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(runId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(key(secret));
}

export async function verifyRunToken(
  secret: string,
  token: string | undefined | null,
): Promise<RunTokenClaims> {
  if (!token) throw new RunTokenError("missing run token");
  try {
    const { payload } = await jwtVerify(token, key(secret), {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
    });
    if (!payload.sub || payload.exp === undefined) throw new RunTokenError("malformed run token");
    return { runId: payload.sub, expiresAt: new Date(payload.exp * 1000) };
  } catch (err) {
    if (err instanceof RunTokenError) throw err;
    if (err instanceof errors.JOSEError) throw new RunTokenError(`invalid run token: ${err.code}`);
    throw err;
  }
}

/** Pulls a token out of `Bearer x`, `x-api-key: x`, or HTTP Basic auth (git sends the password there). */
export function extractToken(headers: {
  authorization?: string | undefined;
  "x-api-key"?: string | string[] | undefined;
}): string | null {
  const apiKey = headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey) return apiKey;
  const auth = headers.authorization;
  if (!auth) return null;
  const [scheme, value] = auth.split(" ", 2);
  if (!value) return null;
  if (scheme?.toLowerCase() === "bearer") return value;
  if (scheme?.toLowerCase() === "basic") {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon >= 0 ? decoded.slice(colon + 1) : null;
  }
  return null;
}

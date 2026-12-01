import { createHash } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import type { User } from "./auth.ts";

export type OidcConfig = {
  issuer: string;
  audience: string;
  jwksUrl: string;
  algorithm: "RS256" | "ES256" | "PS256";
  authorizedParty?: string;
};

export function oidcVerifier(config: OidcConfig): (token: string) => Promise<User | null> {
  const jwks = createRemoteJWKSet(new URL(config.jwksUrl));
  return async (token) => {
    try {
      const { payload } = await jwtVerify(
        token,
        (header, jws) => {
          if (typeof header.kid !== "string" || !header.kid) {
            throw new errors.JWSInvalid("a signing key ID is required");
          }
          return jwks(header, jws);
        },
        {
          issuer: config.issuer,
          audience: config.audience,
          algorithms: [config.algorithm],
          requiredClaims: ["sub", "exp"],
        },
      );
      const { sub, name, exp, aud, azp } = payload;
      if (
        typeof sub !== "string" ||
        !sub ||
        !Number.isFinite(exp) ||
        (Array.isArray(aud) && aud.length !== 1)
      )
        return null;
      if (config.authorizedParty !== undefined && azp !== config.authorizedParty) return null;

      const identity = createHash("sha256")
        .update(JSON.stringify([config.issuer, sub]))
        .digest("base64url");
      return {
        id: `oidc:${identity}`,
        name: (typeof name === "string" && name.trim() ? name : sub).slice(0, 128),
      };
    } catch (err) {
      if (
        err instanceof errors.JWTClaimValidationFailed ||
        err instanceof errors.JWTExpired ||
        err instanceof errors.JWTInvalid ||
        err instanceof errors.JWSInvalid ||
        err instanceof errors.JOSENotSupported ||
        err instanceof errors.JOSEAlgNotAllowed ||
        err instanceof errors.JWKSNoMatchingKey ||
        err instanceof errors.JWKSMultipleMatchingKeys ||
        err instanceof errors.JWSSignatureVerificationFailed
      )
        return null;
      throw err;
    }
  };
}

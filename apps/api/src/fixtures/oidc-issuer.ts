import { once } from "node:events";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export async function startOidcIssuer({ duplicateKid = false } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const keys = [jwk];
  if (duplicateKid) {
    const { publicKey: secondKey } = await generateKeyPair("RS256");
    keys.push({ ...jwk, ...(await exportJWK(secondKey)) });
  }
  const server = createServer((request, response) => {
    if (request.url !== "/jwks") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("JWKS server failed to bind");
  const issuer = `http://127.0.0.1:${address.port}`;
  const audience = "cloud-agents-test";
  return {
    issuer,
    audience,
    jwksUrl: `${issuer}/jwks`,
    algorithm: "RS256" as const,
    sign(claims: Record<string, unknown> = {}, kid: string | null = jwk.kid) {
      return new SignJWT({
        iss: issuer,
        aud: audience,
        sub: "subject-1",
        exp: Math.floor(Date.now() / 1000) + 60,
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", ...(kid !== null ? { kid } : {}) })
        .sign(privateKey);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

import { SignJWT, UnsecuredJWT } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startOidcIssuer } from "./fixtures/oidc-issuer.ts";
import { oidcVerifier } from "./oidc.ts";

let provider: Awaited<ReturnType<typeof startOidcIssuer>>;
let verify: ReturnType<typeof oidcVerifier>;

beforeAll(async () => {
  provider = await startOidcIssuer();
  verify = oidcVerifier(provider);
});
afterAll(async () => provider?.close());

it("uses issuer and subject for a stable owner independent of display name", async () => {
  const alice = await verify(await provider.sign({ name: "Alice" }));
  expect(alice).toMatchObject({ id: expect.stringMatching(/^oidc:/), name: "Alice" });
  expect(await verify(await provider.sign({ name: "New name" }))).toMatchObject({ id: alice?.id });
  expect((await verify(await provider.sign({ sub: "subject-2" })))?.id).not.toBe(alice?.id);
});

it("rejects wrong issuer or audience, invalid subjects, expiry violations, and unknown keys", async () => {
  const tokens = await Promise.all([
    provider.sign({ iss: "https://other.example" }),
    provider.sign({ aud: "another-client" }),
    provider.sign({ aud: [provider.audience, "another-client"] }),
    provider.sign({ sub: "" }),
    provider.sign({ sub: 42 }),
    provider.sign({ exp: undefined }),
    provider.sign({ exp: 1 }),
    provider.sign({}, "unknown-key"),
  ]);
  for (const token of tokens) await expect(verify(token)).resolves.toBeNull();
});

it("rejects alg none and HS256", async () => {
  const claims = {
    iss: provider.issuer,
    aud: provider.audience,
    sub: "subject",
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const unsecured = new UnsecuredJWT(claims).encode();
  const symmetric = await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", kid: "test-key" })
    .sign(new TextEncoder().encode("shared-secret"));
  await expect(verify(unsecured)).resolves.toBeNull();
  await expect(verify(symmetric)).resolves.toBeNull();
});

it("pins the authorized party when configured", async () => {
  const origin = "https://app.example";
  const verifyParty = oidcVerifier({ ...provider, authorizedParty: origin });
  await expect(verifyParty(await provider.sign())).resolves.toBeNull();
  await expect(verifyParty(await provider.sign({ azp: "https://other.example" }))).resolves.toBeNull();
  await expect(verifyParty(await provider.sign({ azp: origin }))).resolves.toMatchObject({
    name: "subject-1",
  });
});

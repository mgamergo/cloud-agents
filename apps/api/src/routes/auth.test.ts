import { DevLoginBody, Me } from "@ca/contracts";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { startOidcIssuer } from "../fixtures/oidc-issuer.ts";
import { registerAuthRoutes } from "./auth.ts";

it("returns 404 for development login when disabled", async () => {
  const app = Fastify();
  app.register(cookie);
  registerAuthRoutes(app, {
    sessionSecret: "s".repeat(40),
    cookieSecure: false,
    enableDevLogin: false,
    devRepos: [],
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/dev-login",
      payload: { name: "Ada" },
    });
    expect(response.statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it("allows development login when enabled and preserves distinct identities", async () => {
  const app = Fastify();
  app.register(cookie);
  registerAuthRoutes(app, {
    sessionSecret: "s".repeat(40),
    cookieSecure: false,
    enableDevLogin: true,
    devRepos: [],
  });
  async function devLogin(name: string) {
    const response = await app.inject({ method: "POST", url: "/v1/auth/dev-login", payload: { name } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toMatch(/^ca_session=/);
    return Me.parse(response.json()).id;
  }

  try {
    const spaced = await devLogin(" Ada Lovelace ");
    expect(await devLogin("ada lovelace")).toBe(spaced);
    const hyphenated = await devLogin("Ada-Lovelace");
    expect(hyphenated).toBe("dev:ada-lovelace");
    const doubleSpaced = await devLogin("Ada  Lovelace");
    expect(new Set([spaced, hyphenated, doubleSpaced]).size).toBe(3);
  } finally {
    await app.close();
  }
});

it("rejects names outside the supported development identity alphabet", () => {
  expect(DevLoginBody.safeParse({ name: "José" }).success).toBe(false);
  expect(DevLoginBody.safeParse({ name: "Josë" }).success).toBe(false);
});

it("exchanges a signed token for the existing cookie and refuses cross-origin requests", async () => {
  const issuer = await startOidcIssuer();
  const app = Fastify();
  app.register(cookie);
  app.decorateRequest("user", null);
  registerAuthRoutes(app, {
    sessionSecret: "s".repeat(40),
    cookieSecure: true,
    enableDevLogin: false,
    devRepos: [],
    oidc: issuer,
  });
  try {
    const token = await issuer.sign({ sub: "dev:alice", name: "Alice" });
    const login = (site: string) =>
      app.inject({
        method: "POST",
        url: "/v1/auth/oidc",
        headers: { authorization: `Bearer ${token}`, "sec-fetch-site": site },
      });
    expect((await login("same-site")).statusCode).toBe(401);
    const response = await login("same-origin");
    expect(response.statusCode).toBe(200);
    const session = response.headers["set-cookie"];
    expect(session).toMatch(/; HttpOnly; Secure; SameSite=Lax$/);
    if (typeof session !== "string") throw new Error("session cookie was not set");
    const me = await app.inject({ url: "/v1/me", headers: { cookie: session.split(";")[0] } });
    expect(me.statusCode).toBe(200);
    const user = Me.parse(me.json());
    expect(user).toMatchObject({ id: expect.stringMatching(/^oidc:/), name: "Alice" });
    expect(user).toEqual(Me.parse(response.json()));
  } finally {
    await app.close();
    await issuer.close();
  }
});

it.each(["ambiguous key", "missing kid", "JWKS outage"] as const)(
  "classifies an OIDC exchange with %s",
  async (scenario) => {
    const issuer = await startOidcIssuer({ duplicateKid: scenario === "ambiguous key" });
    const app = Fastify();
    app.register(cookie);
    registerAuthRoutes(app, {
      sessionSecret: "s".repeat(40),
      cookieSecure: false,
      enableDevLogin: false,
      devRepos: [],
      oidc: issuer,
    });

    try {
      const token = await issuer.sign({}, scenario === "missing kid" ? null : undefined);
      if (scenario === "JWKS outage") await issuer.close();
      const response = await app.inject({
        method: "POST",
        url: "/v1/auth/oidc",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.headers["set-cookie"]).toBeUndefined();
      if (scenario === "JWKS outage") {
        expect(response.statusCode).toBe(503);
        expect(response.headers["retry-after"]).toBe("5");
        expect(response.json()).toEqual({
          error: "auth_unavailable",
          message: "identity provider is unavailable",
        });
      } else {
        expect(response.statusCode).toBe(401);
        expect(response.headers["retry-after"]).toBeUndefined();
        expect(response.json()).toEqual({ error: "unauthorized", message: "invalid identity token" });
      }
    } finally {
      await app.close();
      if (scenario !== "JWKS outage") await issuer.close();
    }
  },
);

it("returns the public trace URL template", async () => {
  const app = Fastify();
  app.register(cookie);
  registerAuthRoutes(app, {
    sessionSecret: "s".repeat(40),
    cookieSecure: false,
    enableDevLogin: false,
    devRepos: [],
    traceUrlTemplate: "https://traces.example.test/trace/{traceId}",
  });

  try {
    const response = await app.inject({ url: "/v1/config" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      devLoginEnabled: false,
      traceUrlTemplate: "https://traces.example.test/trace/{traceId}",
    });
  } finally {
    await app.close();
  }
});

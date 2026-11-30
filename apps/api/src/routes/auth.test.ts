import { DevLoginBody, Me } from "@ca/contracts";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { expect, it } from "vitest";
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

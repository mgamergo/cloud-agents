import type { IncomingMessage } from "node:http";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  type AdminServer,
  createAdminServer,
  evaluateReadiness,
  isTrustedOperationalRequest,
  type ReadinessCheck,
} from "./admin-server.ts";
import { createLogger } from "./log.ts";
import { createMetricsRegistry } from "./metrics.ts";

function testLogger() {
  return createLogger(
    "admin-test",
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  );
}

async function startAdmin(
  checks: readonly ReadinessCheck[] = [],
): Promise<{ admin: AdminServer; baseUrl: string }> {
  const metrics = createMetricsRegistry("admin-test");
  const admin = createAdminServer({ metrics, checks, log: testLogger() });
  const port = await admin.listen(0, "127.0.0.1");
  return { admin, baseUrl: `http://127.0.0.1:${port}` };
}

describe("evaluateReadiness", () => {
  it("passes empty and all-true checks", async () => {
    await expect(evaluateReadiness([])).resolves.toEqual({ ok: true, checks: {} });
    await expect(
      evaluateReadiness([
        { name: "one", check: () => true },
        { name: "two", check: async () => true },
      ]),
    ).resolves.toEqual({ ok: true, checks: { one: true, two: true } });
  });

  it("treats false and thrown checks as failures", async () => {
    const result = await evaluateReadiness([
      { name: "false", check: () => false },
      { name: "throws", check: () => Promise.reject(new Error("down")) },
      { name: "true", check: () => true },
    ]);
    expect(result).toEqual({ ok: false, checks: { false: false, throws: false, true: true } });
  });
});

describe("admin server", () => {
  it("serves healthz", async () => {
    const { admin, baseUrl } = await startAdmin();
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({ ok: true });
    } finally {
      await admin.close();
    }
  });

  it("serves readyz with 200 when all checks pass", async () => {
    const { admin, baseUrl } = await startAdmin([
      { name: "database", check: () => true },
      { name: "listener", check: async () => true },
    ]);
    try {
      const response = await fetch(`${baseUrl}/readyz`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, checks: { database: true, listener: true } });
    } finally {
      await admin.close();
    }
  });

  it("serves readyz with 503 and check details when a check fails or throws", async () => {
    const { admin, baseUrl } = await startAdmin([
      { name: "database", check: () => true },
      { name: "listener", check: () => false },
      { name: "redis", check: () => Promise.reject(new Error("down")) },
    ]);
    try {
      const response = await fetch(`${baseUrl}/readyz`);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        checks: { database: true, listener: false, redis: false },
      });
    } finally {
      await admin.close();
    }
  });

  it("serves Prometheus metrics with the registry content type", async () => {
    const metrics = createMetricsRegistry("api");
    metrics.registerPool({ totalCount: 7, idleCount: 5, waitingCount: 1 }, "main");
    const admin = createAdminServer({ metrics, checks: [], log: testLogger() });
    const port = await admin.listen(0, "127.0.0.1");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(metrics.contentType);
      const text = await response.text();
      expect(text).toContain('ca_pg_pool_connections{pool="main",state="total",service="api"} 7');
    } finally {
      await admin.close();
    }
  });

  it("returns a JSON 500 when a route fails before headers are sent", async () => {
    const base = createMetricsRegistry("admin-test");
    const metrics = { ...base, metrics: () => Promise.reject<string>(new Error("registry failed")) };
    const admin = createAdminServer({ metrics, checks: [], log: testLogger() });
    const port = await admin.listen(0, "127.0.0.1");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({ error: "internal_error" });
    } finally {
      await admin.close();
    }
  });

  it("returns 404 for unknown paths and unsupported methods", async () => {
    const { admin, baseUrl } = await startAdmin();
    try {
      for (const response of [
        await fetch(`${baseUrl}/nope`),
        await fetch(`${baseUrl}/healthz`, { method: "POST" }),
      ]) {
        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    } finally {
      await admin.close();
    }
  });

  it("closes cleanly", async () => {
    const { admin, baseUrl } = await startAdmin();
    const response = await fetch(`${baseUrl}/healthz`);
    expect(response.status).toBe(200);
    await admin.close();
    expect(admin.server.listening).toBe(false);
  });
});

describe("isTrustedOperationalRequest", () => {
  const fakeReq = (remoteAddress: string, authorization?: string) =>
    ({
      socket: { remoteAddress },
      headers: authorization ? { authorization } : {},
    }) as unknown as IncomingMessage;

  it("allows loopback without a token and rejects non-loopback callers without a matching bearer token", () => {
    expect(isTrustedOperationalRequest(fakeReq("127.0.0.1"))).toBe(true);
    expect(isTrustedOperationalRequest(fakeReq("::1"))).toBe(true);
    expect(isTrustedOperationalRequest(fakeReq("172.20.0.5"))).toBe(false);
    expect(isTrustedOperationalRequest(fakeReq("172.20.0.5"), "secret")).toBe(false);
    expect(isTrustedOperationalRequest(fakeReq("172.20.0.5", "Bearer wrong"), "secret")).toBe(false);
    expect(isTrustedOperationalRequest(fakeReq("172.20.0.5", "Bearer secret"), "secret")).toBe(true);
  });
});

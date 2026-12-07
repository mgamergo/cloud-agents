import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { drainHttp } from "./http-shutdown.ts";
import type { Logger } from "./log.ts";
import type { MetricsRegistry } from "./metrics.ts";

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Allows operational endpoints (`/metrics`, `/readyz`) on sandbox-facing services only from loopback
 * (in-container healthchecks and local tests) or callers presenting a matching Bearer `adminToken`.
 */
export function isTrustedOperationalRequest(req: IncomingMessage, adminToken?: string): boolean {
  const remote = req.socket?.remoteAddress;
  if (remote && LOOPBACK_ADDRS.has(remote)) return true;
  if (!adminToken) return false;
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return false;
  return timingSafeEqual(sha256(auth.slice(7)), sha256(adminToken));
}

export type ReadinessCheck = { name: string; check: () => Promise<boolean> | boolean };
export type ReadinessResult = { ok: boolean; checks: Record<string, boolean> };

export async function evaluateReadiness(checks: readonly ReadinessCheck[]): Promise<ReadinessResult> {
  const results = await Promise.all(
    checks.map(async ({ name, check }) => {
      try {
        return [name, await check()] as const;
      } catch {
        return [name, false] as const;
      }
    }),
  );
  return {
    ok: results.every(([, ok]) => ok),
    checks: Object.fromEntries(results),
  };
}

export type AdminServer = {
  server: Server;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createAdminServer(opts: {
  metrics: MetricsRegistry;
  checks: readonly ReadinessCheck[];
  log: Logger;
}): AdminServer {
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && path === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && path === "/readyz") {
      const result = await evaluateReadiness(opts.checks);
      sendJson(res, result.ok ? 200 : 503, result);
      return;
    }
    if (req.method === "GET" && path === "/metrics") {
      const body = await opts.metrics.metrics();
      res.writeHead(200, { "content-type": opts.metrics.contentType });
      res.end(body);
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  };

  const server = createServer((req, res) => {
    void route(req, res).catch((err: unknown) => {
      opts.log.error({ err }, "admin request failed");
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
        return;
      }
      res.end();
    });
  });

  return {
    server,
    listen(port, host = "0.0.0.0") {
      return new Promise<number>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          const address = server.address();
          if (address !== null && typeof address === "object") {
            resolve(address.port);
            return;
          }
          reject(new Error("admin server has no bound port"));
        });
      });
    },
    close: () => drainHttp(server),
  };
}

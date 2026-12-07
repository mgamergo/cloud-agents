import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { CloseCode, type GatewayToSandbox, type RunStatus } from "@ca/contracts";
import { getRun, type Pool, PostgresListener } from "@ca/db";
import {
  type BlobStore,
  createMetricsRegistry,
  drainHttp,
  evaluateReadiness,
  extractToken,
  isTrustedOperationalRequest,
  type Logger,
  type MetricsRegistry,
  type Redis,
  RunTokenError,
  verifyRunToken,
} from "@ca/server-kit";
import { WebSocketServer } from "ws";
import { handleArtifact } from "./artifacts.ts";
import { SandboxConnection } from "./connection.ts";
import { createGatewayMetrics } from "./metrics.ts";
import { ProgressTracker } from "./progress.ts";

export type GatewayDeps = {
  pool: Pool;
  databaseUrl: string;
  redis: Redis;
  blobs: BlobStore;
  log: Logger;
  tokenSecret: string;
  progressEveryMs?: number;
  metrics?: MetricsRegistry;
  adminToken?: string | undefined;
};

export type Gateway = { server: Server; listen(port: number): Promise<number>; close(): Promise<void> };

export async function cancelledAmong(pool: Pool, runIds: string[]): Promise<string[]> {
  if (runIds.length === 0) return [];
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM runs WHERE id = ANY($1::uuid[]) AND status = 'CANCELLING'",
    [runIds],
  );
  return rows.map(({ id }) => id);
}

/** Serves sandbox WebSockets, artifact uploads, and the health endpoint. */
export async function createGateway(deps: GatewayDeps): Promise<Gateway> {
  const { pool, databaseUrl, redis, blobs, log, tokenSecret } = deps;
  const metrics = deps.metrics ?? createMetricsRegistry("gateway");
  const connections = new Set<SandboxConnection>();
  let progress: ProgressTracker | undefined;
  const gatewayMetrics = createGatewayMetrics(metrics, () => ({
    activeConnections: connections.size,
    progressDirtyRuns: progress?.dirtyCount ?? 0,
  }));
  const tracker = new ProgressTracker(pool, log, deps.progressEveryMs ?? 2000, () =>
    gatewayMetrics.progressFlushErrors.inc(),
  );
  progress = tracker;
  tracker.start();

  const cancels = new PostgresListener({
    databaseUrl,
    name: "gateway-cancel",
    channels: ["run_cancel"],
    log,
    onNotify: (_, runId) => {
      for (const connection of connections) {
        if (connection.runId === runId) connection.cancel();
      }
    },
    onSubscribed: () => void reconcileCancels(),
  });
  let closing = false;
  // NOTIFY is not replayed, so a cancel committed while the listener was down is only found by this query.
  // It retries with backoff until it succeeds: the subscription is already up and will not call us again.
  const reconcileCancels = async (attempt = 0): Promise<void> => {
    if (closing) return;
    try {
      const cancelling = new Set(
        await cancelledAmong(
          pool,
          Array.from(connections, ({ runId }) => runId),
        ),
      );
      for (const connection of connections) {
        if (cancelling.has(connection.runId)) connection.cancel();
      }
    } catch (err) {
      log.warn({ err, attempt }, "cancel reconciliation failed; retrying");
      setTimeout(() => void reconcileCancels(attempt + 1), Math.min(30_000, 500 * 2 ** attempt)).unref();
    }
  };
  await cancels.start();

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const server = createServer(async (req, res) => {
    if (closing) {
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    try {
      const path = req.url?.split("?", 1)[0];
      if (req.method === "GET" && path === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && (path === "/metrics" || path === "/readyz")) {
        if (!isTrustedOperationalRequest(req, deps.adminToken)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        if (path === "/metrics") {
          res.writeHead(200, { "content-type": metrics.contentType });
          res.end(await metrics.metrics());
          return;
        }
        const readiness = await evaluateReadiness([
          {
            name: "postgres",
            check: async () => {
              await pool.query("SELECT 1");
              return true;
            },
          },
          { name: "redis", check: async () => (await redis.ping()) === "PONG" },
          { name: "cancelListener", check: () => cancels.isSubscribed },
        ]);
        res.writeHead(readiness.ok ? 200 : 503, { "content-type": "application/json" });
        res.end(JSON.stringify(readiness));
        return;
      }
      if (await handleArtifact(req, res, { pool, blobs, tokenSecret, log, metrics: gatewayMetrics })) return;
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (err) {
      log.error({ err }, "http handler failed");
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    }
  });

  server.on("upgrade", async (req, socket, head) => {
    if (closing || req.url?.split("?", 1)[0] !== "/v1/sandbox") {
      socket.destroy();
      return;
    }
    const onError = () => socket.destroy();
    socket.on("error", onError);
    try {
      let runId: string | undefined;
      let acceptedRunId: string | undefined;
      let rejectReason = "invalid run token";
      let rejectStatus: RunStatus | undefined;
      try {
        const claims = await verifyRunToken(tokenSecret, extractToken(req.headers));
        runId = claims.runId;
        const run = await getRun(pool, claims.runId);
        if (!run) rejectReason = "run not found";
        else if (run.status === "PROVISIONING" || run.status === "RUNNING" || run.status === "FINALIZING") {
          acceptedRunId = claims.runId;
        } else {
          rejectStatus = run.status;
          rejectReason = `run is ${run.status}`;
        }
      } catch (err) {
        if (!(err instanceof RunTokenError)) throw err;
      }
      if (closing || socket.destroyed) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", (err) => log.warn({ err, runId }, "sandbox socket error"));
        if (acceptedRunId === undefined) {
          log.info({ runId, reason: rejectReason, status: rejectStatus }, "sandbox connection rejected");
          ws.send(
            JSON.stringify({
              type: "reject",
              reason: rejectReason,
              status: rejectStatus,
            } satisfies GatewayToSandbox),
          );
          ws.close(CloseCode.Rejected, rejectReason);
          return;
        }
        const connection = new SandboxConnection(ws, acceptedRunId, {
          pool,
          redis,
          blobs,
          log,
          progress: tracker,
          metrics: gatewayMetrics,
        });
        connections.add(connection);
        ws.on("close", () => void connection.close().finally(() => connections.delete(connection)));
      });
    } catch (err) {
      log.error({ err }, "sandbox upgrade failed");
      socket.destroy();
    } finally {
      socket.off("error", onError);
    }
  });

  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, () => {
          server.off("error", reject);
          const address = server.address();
          if (address && typeof address !== "string") resolve(address.port);
          else reject(new Error("gateway is not listening on a TCP port"));
        });
      });
    },
    async close() {
      closing = true;
      const timer = new AbortController();
      const sockets = Promise.race([
        Promise.allSettled([...connections].map((connection) => connection.close())),
        delay(8_000, undefined, { signal: timer.signal }),
      ]).finally(() => {
        timer.abort();
        for (const ws of wss.clients) ws.terminate();
        wss.close();
      });
      await Promise.all([drainHttp(server), sockets, cancels.stop()]);
      await tracker.stop();
    },
  };
}

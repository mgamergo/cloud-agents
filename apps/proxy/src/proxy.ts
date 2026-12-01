import { createServer, type Server } from "node:http";
import type { Pool } from "@ca/db";
import type { Logger } from "@ca/server-kit";
import { MAX_GIT_BODY_BYTES, MODEL_STAGING_PER_REQUEST, stagingBudget } from "./body.ts";
import type { ProxyConfig } from "./config.ts";
import { handleGit } from "./git.ts";
import { handleLlm, type ModelCall } from "./llm.ts";

// Allow for Postgres's 5-second connection timeout after aborting upstream model streams.
const MODEL_DRAIN_TIMEOUT_MS = 8_000;

/** Shared dependencies of the proxy routes. */
export type ProxyDeps = { pool: Pool; log: Logger; config: ProxyConfig };

/** Proxy server and its lifecycle methods. */
export type Proxy = { server: Server; listen(port: number): Promise<number>; close(): Promise<void> };

/** Creates the HTTP server for health, model, and Git requests. */
export function createProxy(deps: ProxyDeps): Proxy {
  const reserveModel = stagingBudget(deps.config.modelStagingBytes, MODEL_STAGING_PER_REQUEST);
  const reserveGit = stagingBudget(deps.config.gitStagingBytes, MAX_GIT_BODY_BYTES);
  const modelCalls = new Map<ModelCall, Promise<void>>();
  let closing: Promise<void> | undefined;
  const server = createServer(async (req, res) => {
    if (closing) {
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    const path = req.url?.split("?", 1)[0] ?? "";
    try {
      if (req.method === "GET" && path === "/healthz") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      } else if (path.startsWith("/llm/")) {
        const call: ModelCall = {};
        const handling = handleLlm(req, res, deps, path, call, reserveModel);
        modelCalls.set(call, handling);
        try {
          await handling;
        } finally {
          modelCalls.delete(call);
        }
      } else if (path.startsWith("/git/")) {
        await handleGit(req, res, deps, path, reserveGit);
      } else {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      }
    } catch (err) {
      deps.log.error({ err }, "proxy request failed");
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("bad gateway");
      }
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
          else reject(new Error("proxy is not listening on a TCP port"));
        });
      });
    },
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }).finally(async () => {
        if (modelCalls.size === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(modelCalls.values()),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, MODEL_DRAIN_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        for (const call of modelCalls.keys()) {
          deps.log.error(
            { runId: call.runId ?? null, usage: call.meter?.usage ?? call.usage ?? null },
            "model handler still pending at shutdown; usage may be unrecorded",
          );
        }
      });
      return closing;
    },
  };
}

import { createServer, type Server } from "node:http";
import type { Pool } from "@ca/db";
import type { Logger } from "@ca/server-kit";
import type { ProxyConfig } from "./config.ts";
import { handleGit } from "./git.ts";
import { handleLlm } from "./llm.ts";

/** Shared dependencies of the proxy routes. */
export type ProxyDeps = { pool: Pool; log: Logger; config: ProxyConfig };

/** Proxy server and its lifecycle methods. */
export type Proxy = { server: Server; listen(port: number): Promise<number>; close(): Promise<void> };

/** Creates the HTTP server for health, model, and Git requests. */
export function createProxy(deps: ProxyDeps): Proxy {
  const server = createServer(async (req, res) => {
    const path = req.url?.split("?", 1)[0] ?? "";
    try {
      if (req.method === "GET" && path === "/healthz") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      } else if (path.startsWith("/llm/")) {
        await handleLlm(req, res, deps, path);
      } else if (path.startsWith("/git/")) {
        await handleGit(req, res, deps, path);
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
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

import { createServer, type Server } from "node:http";
import { drainHttp } from "@ca/server-kit";
import { z } from "zod";
import { runGitHttpBackend } from "./cgi.ts";
import { githubRest, MOCK_APP_CREDENTIAL } from "./rest.ts";

export { MOCK_APP_CREDENTIAL } from "./rest.ts";

const gitPath =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

export function createGithubMock({
  reposDir,
  log,
  appCredential = MOCK_APP_CREDENTIAL,
}: {
  reposDir: string;
  log?: (msg: string) => void;
  appCredential?: string;
}): {
  server: Server;
  listen(port: number): Promise<number>;
  close(): Promise<void>;
} {
  const rest = githubRest(reposDir, appCredential);
  let closing: Promise<void> | undefined;
  const server = createServer((req, res) => {
    if (closing) {
      res.writeHead(503, { connection: "close" }).end();
      return;
    }
    const path = req.url?.split("?", 1)[0] ?? "";
    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    const [, owner, repo, service] = gitPath.exec(path) ?? [];
    if (owner && repo && service) {
      if ([owner, repo].some((part) => part === "." || part === "..")) {
        res.writeHead(404).end();
        return;
      }
      const push =
        service === "git-receive-pack" ||
        (service === "info/refs" &&
          new URLSearchParams(req.url?.slice(path.length)).getAll("service").includes("git-receive-pack"));
      const allowed = push && rest.authorized(req.headers.authorization, `${owner}/${repo}`, true);
      if (push && !allowed) {
        res.writeHead(403).end();
        return;
      }
      void runGitHttpBackend(req, res, {
        projectRoot: reposDir,
        allowPush: allowed,
        pathInfo: `/${owner}/${repo}.git/${service}`,
      });
      return;
    }
    if (path.startsWith("/app/") || path.startsWith("/repos/")) {
      const address = server.address();
      const origin = `http://${req.headers.host ?? (address && typeof address !== "string" ? `localhost:${address.port}` : "localhost")}`;
      // Parse the request target using a fixed origin so a malformed Host cannot affect routing.
      const url = new URL(req.url ?? "/", "http://localhost");
      const host = z.url().safeParse(origin);
      if (host.success) {
        const publicUrl = new URL(host.data);
        url.host = publicUrl.host;
      }
      void rest.handle(req, res, url).catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, () => {
          server.off("error", reject);
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error("GitHub mock did not bind a TCP port"));
            return;
          }
          log?.(`GitHub mock listening on :${address.port}`);
          resolve(address.port);
        });
      });
    },
    close() {
      closing ??= drainHttp(server);
      return closing;
    },
  };
}

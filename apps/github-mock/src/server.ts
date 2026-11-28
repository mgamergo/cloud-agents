import { createServer, type Server } from "node:http";
import { runGitHttpBackend } from "./cgi.ts";

const gitPath =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

export function createGithubMock({ reposDir, log }: { reposDir: string; log?: (msg: string) => void }): {
  server: Server;
  listen(port: number): Promise<number>;
  close(): Promise<void>;
} {
  const server = createServer((req, res) => {
    const path = req.url?.split("?", 1)[0] ?? "";
    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    const [, owner, repo, service] = gitPath.exec(path) ?? [];
    if (owner && repo && service) {
      void runGitHttpBackend(req, res, {
        projectRoot: reposDir,
        pathInfo: `/${owner}/${repo}.git/${service}`,
      });
      return;
    }
    // The pull request REST API arrives in phase 6.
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
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

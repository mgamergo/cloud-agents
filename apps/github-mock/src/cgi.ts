import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";

async function forwardCgiOutput(stdout: Readable, res: ServerResponse): Promise<void> {
  let pending: Buffer = Buffer.alloc(0);
  for await (const data of stdout) {
    let body: Buffer = data;
    if (!res.headersSent) {
      pending = Buffer.concat([pending, body]);
      const separator = /\r?\n\r?\n/.exec(pending.toString("latin1"));
      if (!separator) {
        if (pending.length > 64 * 1024) throw new Error("git CGI headers are too large");
        continue;
      }

      for (const line of pending.subarray(0, separator.index).toString("latin1").split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon < 1) throw new Error("malformed git CGI header");
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") {
          const status = /^(\d{3})(?: |$)/.exec(value)?.[1];
          if (!status) throw new Error("malformed git CGI status");
          res.statusCode = Number(status);
        } else {
          res.appendHeader(name, value);
        }
      }

      res.writeHead(res.statusCode);
      body = pending.subarray(separator.index + separator[0].length);
      pending = Buffer.alloc(0);
    }
    if (body.length > 0) {
      await new Promise<void>((resolve, reject) => {
        res.write(body, (err) => (err ? reject(err) : resolve()));
      });
    }
  }
}

export async function runGitHttpBackend(
  req: IncomingMessage,
  res: ServerResponse,
  { projectRoot, pathInfo, allowPush }: { projectRoot: string; pathInfo: string; allowPush: boolean },
): Promise<void> {
  const queryStart = req.url?.indexOf("?") ?? -1;
  const child = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathInfo,
      QUERY_STRING: queryStart < 0 ? "" : req.url?.slice(queryStart + 1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      ...(allowPush ? { REMOTE_USER: "mock" } : {}),
      REMOTE_ADDR: "127.0.0.1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.receivepack",
      GIT_CONFIG_VALUE_0: allowPush ? "true" : "false",
      ...(req.headers["content-encoding"] === "gzip" ? { HTTP_CONTENT_ENCODING: "gzip" } : {}),
    },
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  child.stderr.on("data", (data: Buffer) => console.error(data.toString().trimEnd()));
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    // Git can reject a request before reading its body.
    if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") console.error(err);
  });
  req.once("error", () => child.kill());
  res.once("close", () => {
    if (!res.writableFinished) child.kill();
  });
  req.pipe(child.stdin);

  try {
    const [code] = await Promise.all([exit, forwardCgiOutput(child.stdout, res)]);
    if (code !== 0 || !res.headersSent) throw new Error(`git http-backend exited with status ${code}`);
    res.end();
  } catch (err) {
    child.kill();
    if (res.destroyed) return;
    console.error(err);
    if (res.headersSent) {
      res.destroy();
    } else {
      for (const name of res.getHeaderNames()) res.removeHeader(name);
      res.writeHead(500).end();
    }
  }
}

import { createReadStream, createWriteStream, type ReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SpanKind, withSpan } from "@ca/server-kit";
import { authorizeRun, type RunContext } from "./auth.ts";
import { MAX_GIT_BODY_BYTES, refuseOversizedBody, refuseStagingBudget, type stagingBudget } from "./body.ts";
import { statusClass } from "./metrics.ts";
import type { ProxyRouteDeps } from "./proxy.ts";

const GIT_PATH = /^\/git\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack)$/;
const REQUEST_HEADERS = ["content-type", "content-encoding", "accept", "git-protocol", "user-agent"];
const RESPONSE_HEADERS = ["content-type", "cache-control"];

class OversizedGitBody extends Error {}

async function* boundedGitBody(req: IncomingMessage): AsyncGenerator<Buffer> {
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new Error("expected binary HTTP request body");
    bytes += chunk.length;
    if (bytes > MAX_GIT_BODY_BYTES) throw new OversizedGitBody();
    yield chunk;
  }
}

function respond(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(message);
}

async function authorizeRepo(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyRouteDeps,
  repo: string,
): Promise<RunContext | null> {
  if (res.destroyed) return null;
  const run = await authorizeRun(deps.pool, deps.config.runTokenSecret, req.headers);
  if (!run) {
    res.setHeader("WWW-Authenticate", 'Basic realm="cloud-agents"');
    respond(res, 401, "invalid run token");
    return null;
  }
  if (run.status !== "PROVISIONING" && run.status !== "RUNNING") {
    respond(res, 403, `run is ${run.status}`);
    return null;
  }
  // Failing the run is left to /llm, the agent's next model call.
  if (run.usedTokens >= run.tokenBudget) {
    respond(res, 403, "token budget exhausted");
    return null;
  }
  if (repo !== run.repo) {
    respond(res, 403, "this run cannot read that repository");
    return null;
  }
  return run;
}

async function forwardGit(
  req: IncomingMessage,
  res: ServerResponse,
  config: ProxyRouteDeps["config"],
  upstreamPath: string,
  body?: ReadStream,
): Promise<void> {
  if (res.destroyed) return;
  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const { gitUpstream, gitUpstreamToken } = config;
  if (gitUpstreamToken) {
    headers.set(
      "authorization",
      `Basic ${Buffer.from(`x-access-token:${gitUpstreamToken}`).toString("base64")}`,
    );
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once("close", onClose);
  try {
    const upload: RequestInit = body ? { body: Readable.toWeb(body), duplex: "half" } : {};
    const upstream = await fetch(gitUpstream + upstreamPath, {
      method: body ? "POST" : "GET",
      ...upload,
      headers,
      signal: controller.signal,
      redirect: "manual",
    });
    res.statusCode = upstream.status;
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    if (upstream.body) await pipeline(upstream.body, res, { signal: controller.signal });
    else res.end();
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    res.off("close", onClose);
  }
}

async function forwardStagedGit(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyRouteDeps,
  repoFullName: string,
  upstreamPath: string,
  reserve: ReturnType<typeof stagingBudget>,
): Promise<void> {
  if (Number(req.headers["content-length"]) > MAX_GIT_BODY_BYTES) return refuseOversizedBody(req, res);
  // Stage the upload without buffering it in memory so authorization can be checked before sending any bytes.
  const release = reserve();
  if (!release) {
    deps.proxyMetrics.stagingRejected.inc({ kind: "git" });
    return refuseStagingBudget(req, res);
  }
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "ca-git-upload-"));
    const file = join(dir, "body");
    await pipeline(boundedGitBody(req), createWriteStream(file));
    if (!(await authorizeRepo(req, res, deps, repoFullName))) return;
    await using body = createReadStream(file);
    await forwardGit(req, res, deps.config, upstreamPath, body);
    return;
  } catch (err) {
    if (!(err instanceof OversizedGitBody)) throw err;
  } finally {
    try {
      if (dir) await rm(dir, { recursive: true, force: true });
    } finally {
      release();
    }
  }
  await refuseOversizedBody(req, res);
}

/** Forwards Git smart-HTTP reads for the run's repository using the proxy's upstream credentials. */
export async function handleGit(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyRouteDeps,
  path: string,
  reserve: ReturnType<typeof stagingBudget>,
): Promise<void> {
  const startedAt = performance.now();
  const query = req.url?.slice(path.length) ?? "";
  const push = "git-receive-pack";
  if (
    path.includes(push) ||
    query.includes(push) ||
    [...new URLSearchParams(query)].some(([name, value]) => name.includes(push) || value.includes(push))
  ) {
    return respond(res, 403, "push is not allowed");
  }
  const [, owner, repo, service] = GIT_PATH.exec(path) ?? [];
  if (
    !owner ||
    owner === "." ||
    owner === ".." ||
    !repo ||
    (service !== "info/refs" && service !== "git-upload-pack")
  ) {
    return respond(res, 404, "not found");
  }
  const method = service === "info/refs" ? "GET" : "POST";
  if (req.method !== method) return respond(res, 405, "method not allowed");
  if (service === "info/refs" && query !== "?service=git-upload-pack") {
    return respond(res, 400, "invalid git service");
  }

  const repoFullName = `${owner}/${repo}`;
  const run = await authorizeRepo(req, res, deps, repoFullName);
  if (!run) return;
  const upstreamPath = `/${repoFullName}.git/${service}${query}`;
  await withSpan(
    "proxy",
    "proxy.git",
    {
      parentTraceParent: run.traceParent,
      kind: SpanKind.CLIENT,
      attributes: { "ca.run_id": run.runId, "ca.repo": repoFullName, "ca.git_service": service },
    },
    async (span) => {
      try {
        if (method === "GET") await forwardGit(req, res, deps.config, upstreamPath);
        else await forwardStagedGit(req, res, deps, repoFullName, upstreamPath, reserve);
      } catch (err) {
        if (!res.headersSent) res.statusCode = 502;
        throw err;
      } finally {
        const durationMs = performance.now() - startedAt;
        deps.proxyMetrics.gitRequests.inc({ service, status_class: statusClass(res.statusCode) });
        deps.proxyMetrics.gitDuration.observe({ service }, durationMs / 1000);
        span.setAttribute("http.response.status_code", res.statusCode);
        deps.log.info(
          { runId: run.runId, repo: repoFullName, service, status: res.statusCode, durationMs },
          "proxy git request completed",
        );
      }
    },
  );
}

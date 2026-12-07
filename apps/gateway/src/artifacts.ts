import type { IncomingMessage, ServerResponse } from "node:http";
import { objectKeys } from "@ca/contracts";
import { getRun, type Pool } from "@ca/db";
import {
  type BlobStore,
  extractToken,
  type Logger,
  RunTokenError,
  verifyRunToken,
  withSpan,
} from "@ca/server-kit";
import type { GatewayMetrics } from "./metrics.ts";

export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

type ArtifactDeps = {
  pool: Pool;
  blobs: BlobStore;
  tokenSecret: string;
  log: Logger;
  metrics: GatewayMetrics;
};

function statusClass(status: number): "2xx" | "4xx" | "5xx" {
  if (status >= 500) return "5xx";
  if (status >= 400) return "4xx";
  return "2xx";
}

/** Handles PUT requests for run artifacts and returns false for unrelated routes. */
export async function handleArtifact(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ArtifactDeps,
): Promise<boolean> {
  const path = req.url?.split("?", 1)[0] ?? "";
  const match = /^\/v1\/runs\/([0-9a-f-]{36})\/artifacts\/(diff|transcript)$/.exec(path);
  const runId = match?.[1];
  const kind = match?.[2];
  if (!runId || (kind !== "diff" && kind !== "transcript")) return false;
  try {
    return await handleArtifactRequest(req, res, deps, runId, kind);
  } catch (err) {
    deps.metrics.artifactsUploaded.inc({ kind, status: "5xx" });
    throw err;
  }
}

async function handleArtifactRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ArtifactDeps,
  runId: string,
  kind: "diff" | "transcript",
): Promise<boolean> {
  let bytes = 0;
  res.setHeader("content-type", "application/json");
  const respond = (status: number, body: { error: string; message?: string } | { key: string }) => {
    deps.metrics.artifactsUploaded.inc({ kind, status: statusClass(status) });
    res.statusCode = status;
    res.end(JSON.stringify(body));
    return true;
  };
  if (req.method !== "PUT") return respond(405, { error: "method_not_allowed" });

  try {
    const claims = await verifyRunToken(deps.tokenSecret, extractToken(req.headers));
    if (claims.runId !== runId) {
      return respond(403, { error: "forbidden", message: "token is for another run" });
    }
  } catch (err) {
    if (!(err instanceof RunTokenError)) throw err;
    return respond(401, { error: "unauthorized", message: err.message });
  }

  const run = await getRun(deps.pool, runId);
  if (!run) return respond(404, { error: "not_found" });
  if (run.status !== "RUNNING") {
    return respond(409, { error: "conflict", message: `run is ${run.status}` });
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_ARTIFACT_BYTES) {
      // The request owns the socket, so let the 413 flush before destroying it.
      res.setHeader("connection", "close");
      res.once("finish", () => req.destroy());
      return respond(413, { error: "too_large" });
    }
    chunks.push(chunk);
  }

  const key = kind === "diff" ? objectKeys.diff(runId) : objectKeys.transcript(runId);
  const contentType = kind === "diff" ? "text/x-diff" : "application/x-ndjson";
  const body = Buffer.concat(chunks, bytes);
  const latest = await getRun(deps.pool, runId);
  if (latest?.status !== "RUNNING") return respond(409, { error: "conflict", message: "run moved on" });
  const created = await withSpan(
    "gateway",
    "gateway.artifact_upload",
    {
      parentTraceParent: run.traceParent,
      attributes: { "ca.run_id": runId, "ca.artifact_kind": kind, "ca.bytes": bytes },
    },
    () => deps.blobs.putIfAbsent(key, body, contentType),
  );
  if (!created && (await deps.blobs.get(key)) !== body.toString()) {
    return respond(409, { error: "conflict", message: "artifact already uploaded with different content" });
  }
  deps.metrics.artifactBytes.inc({ kind }, bytes);
  deps.log.info({ runId, kind, bytes }, "artifact uploaded");
  return respond(200, { key });
}

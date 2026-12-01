import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failRun } from "@ca/db";
import { serveMock } from "@ca/mock-model";
import { z } from "zod";
import { authorizeRun, type RunContext } from "./auth.ts";
import {
  MAX_MODEL_BODY_BYTES,
  refuseOversizedBody,
  refuseStagingBudget,
  type stagingBudget,
} from "./body.ts";
import { addUsage, SseUsageMeter, type Usage, usageFromMessage } from "./metering.ts";
import type { ProxyDeps } from "./proxy.ts";

const MESSAGE_PATH = "/llm/v1/messages";
const COUNT_PATH = "/llm/v1/messages/count_tokens";
const RESPONSE_HEADERS = ["content-type", "request-id", "retry-after", "x-should-retry"];

export type ModelCall = { runId?: string; usage?: Usage; meter?: SseUsageMeter };

const mockRequestSchema = z.looseObject({
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown() })),
  system: z.unknown().optional(),
  tools: z.unknown().optional(),
  model: z.string().optional(),
});

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function modelError(res: ServerResponse, status: number, type: string, message: string): void {
  respond(res, status, { type: "error", error: { type, message } });
}

async function readBody(req: IncomingMessage): Promise<Buffer<ArrayBuffer> | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new Error("expected binary HTTP request body");
    bytes += chunk.length;
    if (bytes > MAX_MODEL_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function authorizeModelCall(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyDeps,
  call: ModelCall,
): Promise<RunContext | null> {
  if (res.destroyed) return null;
  const run = await authorizeRun(deps.pool, deps.config.runTokenSecret, req.headers, (runId) => {
    call.runId = runId;
  });
  if (!run) {
    modelError(res, 401, "authentication_error", "invalid run token");
    return null;
  }
  if (run.status !== "RUNNING") {
    modelError(res, 403, "permission_error", `run is ${run.status}`);
    return null;
  }
  if (run.usedTokens >= run.tokenBudget) {
    await failRun(deps.pool, {
      runId: run.runId,
      code: "budget_exceeded",
      message: "token budget exhausted",
      from: ["RUNNING"],
    });
    res.setHeader("x-should-retry", "false");
    modelError(res, 403, "budget_exceeded", "token budget exhausted for this run");
    return null;
  }
  return run;
}

async function recordUsage(deps: ProxyDeps, runId: string, usage: Usage): Promise<void> {
  try {
    await addUsage(deps.pool, runId, usage);
  } catch (err) {
    deps.log.error({ err, runId, usage }, "could not record model usage");
  }
}

async function serveLive(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyDeps,
  request: { path: string; body: Buffer<ArrayBuffer>; runId: string },
  call: ModelCall,
): Promise<void> {
  const { anthropicApiKey, anthropicBaseUrl } = deps.config;
  if (!anthropicApiKey) throw new Error("model API key is missing");
  if (res.destroyed) return;

  const headers = new Headers({ "content-type": "application/json" });
  try {
    headers.set("x-api-key", anthropicApiKey);
  } catch {
    // Fetch's invalid-header error includes the value it rejected.
    throw new Error("invalid model API key header");
  }
  const version = req.headers["anthropic-version"] ?? "2023-06-01";
  headers.set("anthropic-version", Array.isArray(version) ? version.join(", ") : version);
  const beta = req.headers["anthropic-beta"];
  if (beta !== undefined) headers.set("anthropic-beta", Array.isArray(beta) ? beta.join(", ") : beta);

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  try {
    const { path, body } = request;
    const query = req.url?.slice(path.length) ?? "";
    const upstream = await fetch(`${anthropicBaseUrl}${path.slice("/llm".length)}${query}`, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // A redirect must never carry the API key to a different destination.
      redirect: "manual",
    });
    res.statusCode = upstream.status;
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }

    const contentType = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType === "application/json" && path === MESSAGE_PATH) {
      const responseBody = await upstream.text();
      try {
        const message: unknown = JSON.parse(responseBody);
        call.usage = usageFromMessage(message);
      } catch {
        // Forward even an invalid JSON response so the client can handle the upstream error.
      }
      res.write(responseBody);
    } else if (upstream.body) {
      if (contentType === "text/event-stream" && path === MESSAGE_PATH) call.meter = new SseUsageMeter();
      const decoder = new TextDecoder();
      for await (const chunk of upstream.body) {
        call.meter?.push(decoder.decode(chunk, { stream: true }));
        if (!res.write(chunk)) await once(res, "drain", { signal: controller.signal });
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    const observedUsage = call.meter?.usage ?? call.usage;
    if (observedUsage) await recordUsage(deps, request.runId, observedUsage);
    res.off("close", onClose);
  }
  res.end();
}

/** Handles the Messages and token counting endpoints used by the sandbox SDK. */
export async function handleLlm(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyDeps,
  path: string,
  call: ModelCall,
  reserve: ReturnType<typeof stagingBudget>,
): Promise<void> {
  if (req.method !== "POST" || (path !== MESSAGE_PATH && path !== COUNT_PATH)) {
    return modelError(res, 404, "not_found_error", "not found");
  }
  if (!(await authorizeModelCall(req, res, deps, call))) return;
  if (Number(req.headers["content-length"]) > MAX_MODEL_BODY_BYTES) return refuseOversizedBody(req, res);
  const release = reserve();
  if (!release) return refuseStagingBudget(req, res);
  try {
    const body = await readBody(req);
    if (body === null) return refuseOversizedBody(req, res);
    await handleStagedModelBody(req, res, deps, path, call, body);
  } finally {
    release();
  }
}

async function handleStagedModelBody(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProxyDeps,
  path: string,
  call: ModelCall,
  body: Buffer<ArrayBuffer>,
): Promise<void> {
  // Run status and usage can change while an upload is in flight.
  const run = await authorizeModelCall(req, res, deps, call);
  if (!run) return;
  if (deps.config.modelMode === "live") {
    return serveLive(req, res, deps, { path, body, runId: run.runId }, call);
  }
  if (path === COUNT_PATH) return respond(res, 200, { input_tokens: Math.ceil(body.length / 4) });

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return modelError(res, 400, "invalid_request_error", "invalid JSON body");
  }
  const mockRequest = mockRequestSchema.safeParse(parsed);
  if (!mockRequest.success) return modelError(res, 400, "invalid_request_error", "invalid message request");
  const { usage } = await serveMock(mockRequest.data, res, { delayMs: deps.config.mockDelayMs });
  call.usage = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
  };
  await recordUsage(deps, run.runId, call.usage);
}

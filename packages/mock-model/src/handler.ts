import type { IncomingMessage, ServerResponse } from "node:http";
import { type MockRequest, nextTurn } from "./script.ts";
import { estimateUsage, type MockUsage, sseEvents } from "./sse.ts";

export type MockReply = { usage: MockUsage };

/**
 * Serves one streaming Messages API request with a scripted turn. `delayMs` between events makes the
 * typing effect visible in the UI. Returns the usage it reported, so the proxy can meter mock runs
 * exactly like real ones.
 */
export async function serveMock(
  body: MockRequest & { model?: string },
  res: ServerResponse,
  opts: { delayMs?: number } = {},
): Promise<MockReply> {
  const turn = nextTurn(body);
  const usage = estimateUsage(body, turn);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "request-id": "req_mock",
  });
  for (const chunk of sseEvents(turn, usage, body.model ?? "mock")) {
    if (res.destroyed) break;
    res.write(chunk);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
  }
  res.end();
  return { usage };
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

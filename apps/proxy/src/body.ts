import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";

export const MIB = 1024 * 1024;
export const MAX_MODEL_BODY_BYTES = 32 * MIB;
// Buffer.concat and fetch can temporarily hold a second copy of the body.
export const MODEL_STAGING_PER_REQUEST = 2 * MAX_MODEL_BODY_BYTES;
export const DEFAULT_MODEL_STAGING_MB = 256;
export const DEFAULT_GIT_STAGING_MB = 64;
// The upload is a negotiation, not a packfile. This fits hundreds of thousands of object IDs.
export const MAX_GIT_BODY_BYTES = 16 * MIB;

// Long enough for a client to stop sending once it reads the refusal, short enough that a stalled upload can't pin the handler.
const REFUSED_DRAIN_MS = 10_000;

export function stagingBudget(capacity: number, reservation: number) {
  let reserved = 0;
  return () => {
    if (reserved + reservation > capacity) return;
    reserved += reservation;
    return () => {
      reserved -= reservation;
    };
  };
}

export function refuseOversizedBody(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return refuseBody(req, res, 413, "invalid_request_error", "request body too large");
}

export function refuseStagingBudget(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("Retry-After", 1);
  return refuseBody(req, res, 503, "overloaded_error", "request body staging capacity is busy");
}

async function refuseBody(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
): Promise<void> {
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    connection: "close",
  });
  res.write(body);
  // Discard the upload while the client reads the refusal. Closing with unread bytes can reset the socket.
  res.once("finish", () => req.destroy());
  req.resume();
  const drainDeadline = AbortSignal.timeout(REFUSED_DRAIN_MS);
  try {
    await finished(req, { cleanup: true, signal: drainDeadline });
  } catch (err) {
    if (!res.destroyed && !drainDeadline.aborted) throw err;
  }
  res.end();
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";

export const MAX_MODEL_BODY_BYTES = 32 * 1024 * 1024;
// The upload is a negotiation, not a packfile. This fits hundreds of thousands of object IDs.
export const MAX_GIT_BODY_BYTES = 16 * 1024 * 1024;

// Long enough for a client to stop sending once it reads the 413, short enough that a stalled upload can't pin the handler.
const REFUSED_DRAIN_MS = 10_000;

export async function refuseOversizedBody(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "request body too large" },
  });
  res.writeHead(413, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    connection: "close",
  });
  res.write(body);
  // Discard the upload while the client reads the 413. Closing with unread bytes can reset the socket.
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

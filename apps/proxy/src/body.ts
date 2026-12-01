import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";

export const MAX_MODEL_BODY_BYTES = 32 * 1024 * 1024;
// The upload is a negotiation, not a packfile. This fits hundreds of thousands of object IDs.
export const MAX_GIT_BODY_BYTES = 16 * 1024 * 1024;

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
  try {
    await finished(req, { cleanup: true });
  } catch (err) {
    if (!res.destroyed) throw err;
  }
  res.end();
}

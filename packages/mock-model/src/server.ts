import { createServer } from "node:http";
import { readJson, serveMock } from "./handler.ts";

/** Standalone mock model for local adapter runs: `node packages/mock-model/src/server.ts`. */
const port = Number(process.env.PORT ?? 8787);
createServer(async (req, res) => {
  if (req.method === "POST" && req.url?.startsWith("/v1/messages")) {
    try {
      const body = await readJson(req);
      if (
        typeof body !== "object" ||
        body === null ||
        !("messages" in body) ||
        !Array.isArray(body.messages)
      ) {
        throw new Error("request body must be an object with a messages array");
      }
      await serveMock({ ...body, messages: body.messages }, res, {
        delayMs: Number(process.env.MOCK_DELAY_MS ?? 10),
      });
    } catch (err) {
      if (res.headersSent) {
        res.end();
      } else {
        const message = err instanceof Error ? err.message : String(err);
        res
          .writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
      }
    }
    return;
  }
  res
    .writeHead(404, { "content-type": "application/json" })
    .end('{"type":"error","error":{"type":"not_found_error"}}');
}).listen(port, () => console.log(`mock model listening on :${port}`));

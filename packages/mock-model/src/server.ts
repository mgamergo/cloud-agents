import { createServer } from "node:http";
import { readJson, serveMock } from "./handler.ts";
import type { MockRequest } from "./script.ts";

/** Standalone mock model for local adapter runs: `node packages/mock-model/src/server.ts`. */
const port = Number(process.env.PORT ?? 8787);
createServer(async (req, res) => {
  if (req.method === "POST" && req.url?.startsWith("/v1/messages")) {
    const body = (await readJson(req)) as MockRequest;
    await serveMock(body, res, { delayMs: Number(process.env.MOCK_DELAY_MS ?? 10) });
    return;
  }
  res
    .writeHead(404, { "content-type": "application/json" })
    .end('{"type":"error","error":{"type":"not_found_error"}}');
}).listen(port, () => console.log(`mock model listening on :${port}`));

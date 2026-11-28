import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "./log.ts";

describe("logger redaction", () => {
  it("hides credentials at the root, one level down, and in request headers", () => {
    let out = "";
    const sink = new Writable({
      write(chunk, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    createLogger("test", sink).info({
      token: "t-secret",
      cfg: { ANTHROPIC_API_KEY: "k-secret" },
      req: { headers: { authorization: "a-secret", "x-api-key": "x-secret" } },
      runId: "visible",
    });
    for (const secret of ["t-secret", "k-secret", "a-secret", "x-secret"]) expect(out).not.toContain(secret);
    expect(out).toContain("visible");
  });
});

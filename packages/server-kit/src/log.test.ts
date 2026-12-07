import { Writable } from "node:stream";
import { context, propagation, trace } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "./log.ts";
import { activeTraceContext, initTelemetry, withSpan } from "./telemetry.ts";

afterEach(() => {
  trace.disable();
  propagation.disable();
  context.disable();
});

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

describe("logger trace correlation", () => {
  it("adds trace_id and span_id inside an active span and omits them outside one", async () => {
    let out = "";
    const sink = new Writable({
      write(chunk, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const handle = initTelemetry({ service: "log-test" });
    try {
      const log = createLogger("log-test", sink);
      log.info("outside");
      let expected: { trace_id: string; span_id: string } | undefined;
      await withSpan("log-test", "logging", {}, () => {
        expected = activeTraceContext();
        log.info("inside");
      });

      const lines = out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const outside = lines.find((line) => line.msg === "outside");
      const inside = lines.find((line) => line.msg === "inside");
      expect(outside).toBeDefined();
      expect(inside).toBeDefined();
      expect(outside && "trace_id" in outside).toBe(false);
      expect(outside && "span_id" in outside).toBe(false);
      expect(inside?.trace_id).toBe(expected?.trace_id);
      expect(inside?.span_id).toBe(expected?.span_id);
    } finally {
      await handle.shutdown();
    }
  });
});

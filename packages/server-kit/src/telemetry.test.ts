import { context, propagation, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activeTraceContext,
  createRunTraceParent,
  initTelemetry,
  parseTraceId,
  resolveOtlpTracesUrl,
  SpanKind,
  SpanStatusCode,
  type TelemetryHandle,
  withSpan,
} from "./telemetry.ts";
import { InMemorySpanExporter, SimpleSpanProcessor } from "./testing.ts";

let handle: TelemetryHandle | undefined;

function resetOpenTelemetry(): void {
  trace.disable();
  propagation.disable();
  context.disable();
}

function initMemoryTelemetry(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter();
  handle = initTelemetry({ service: "telemetry-test", spanProcessor: new SimpleSpanProcessor(exporter) });
  return exporter;
}

beforeEach(resetOpenTelemetry);

afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  resetOpenTelemetry();
});

describe("resolveOtlpTracesUrl", () => {
  it("appends the traces path and preserves an existing one", () => {
    expect(resolveOtlpTracesUrl("http://collector:4318")).toBe("http://collector:4318/v1/traces");
    expect(resolveOtlpTracesUrl("http://collector:4318/")).toBe("http://collector:4318/v1/traces");
    expect(resolveOtlpTracesUrl("http://collector:4318/v1/traces")).toBe("http://collector:4318/v1/traces");
    expect(resolveOtlpTracesUrl("http://collector:4318/v1/traces/")).toBe("http://collector:4318/v1/traces");
  });
});

describe("parseTraceId", () => {
  it("accepts a valid W3C traceparent and normalizes it to lowercase", () => {
    const traceId = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
    expect(parseTraceId(`00-${traceId}-0123456789abcdef-01`)).toBe(traceId.toLowerCase());
  });

  it("rejects malformed, future-version and all-zero contexts", () => {
    expect(parseTraceId(null)).toBeNull();
    expect(parseTraceId(undefined)).toBeNull();
    expect(parseTraceId("not-a-traceparent")).toBeNull();
    expect(parseTraceId("01-a1b2c3d4e5f60718293a4b5c6d7e8f90-0123456789abcdef-01")).toBeNull();
    expect(parseTraceId("00-00000000000000000000000000000000-0123456789abcdef-01")).toBeNull();
    expect(parseTraceId("00-a1b2c3d4e5f60718293a4b5c6d7e8f90-0000000000000000-01")).toBeNull();
    expect(parseTraceId(" 00-a1b2c3d4e5f60718293a4b5c6d7e8f90-0123456789abcdef-01")).toBeNull();
  });
});

describe("createRunTraceParent", () => {
  it("returns a valid W3C traceparent without a registered tracer provider", () => {
    const first = createRunTraceParent();
    const second = createRunTraceParent();
    expect(parseTraceId(first.traceParent)).toBe(first.traceId);
    expect(parseTraceId(second.traceParent)).toBe(second.traceId);
    expect(first.traceParent).not.toBe(second.traceParent);
  });

  it("uses the registered provider and records a root run.create span", () => {
    const exporter = initMemoryTelemetry();
    const result = createRunTraceParent({ run: "abc" });
    expect(parseTraceId(result.traceParent)).toBe(result.traceId);
    expect(result.traceParent.split("-")[1]).toBe(result.traceId);
    const span = exporter.getFinishedSpans().find((finished) => finished.name === "run.create");
    expect(span).toBeDefined();
    expect(span?.spanContext().traceId).toBe(result.traceId);
    expect(span?.parentSpanContext).toBeUndefined();
    expect(span?.attributes.run).toBe("abc");
  });

  it("links to the active span without parenting the root run span", async () => {
    const exporter = initMemoryTelemetry();
    await withSpan("test", "outer", {}, () => {
      createRunTraceParent();
    });
    const spans = exporter.getFinishedSpans();
    const outer = spans.find((span) => span.name === "outer");
    const runCreate = spans.find((span) => span.name === "run.create");
    expect(runCreate?.parentSpanContext).toBeUndefined();
    expect(runCreate?.links).toHaveLength(1);
    expect(runCreate?.links[0]?.context.spanId).toBe(outer?.spanContext().spanId);
  });
});

describe("withSpan", () => {
  it("nests child spans in the active trace", async () => {
    const exporter = initMemoryTelemetry();
    await withSpan("test", "outer", {}, async () => {
      await withSpan("test", "inner", {}, () => "done");
    });
    const spans = exporter.getFinishedSpans();
    const outer = spans.find((span) => span.name === "outer");
    const inner = spans.find((span) => span.name === "inner");
    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    expect(inner?.spanContext().traceId).toBe(outer?.spanContext().traceId);
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
  });

  it("continues a remote trace from a parent traceparent", async () => {
    const exporter = initMemoryTelemetry();
    const parent = createRunTraceParent();
    exporter.reset();
    await withSpan("test", "child", { parentTraceParent: parent.traceParent }, () => "done");
    const child = exporter.getFinishedSpans().find((span) => span.name === "child");
    expect(child?.spanContext().traceId).toBe(parent.traceId);
    expect(child?.parentSpanContext?.traceId).toBe(parent.traceId);
    expect(child?.parentSpanContext?.isRemote).toBe(true);
  });

  it("falls back to the active context for an invalid parent traceparent", async () => {
    const exporter = initMemoryTelemetry();
    await withSpan("test", "outer", {}, async () => {
      await withSpan("test", "inner", { parentTraceParent: "invalid" }, () => "done");
    });
    const spans = exporter.getFinishedSpans();
    const outer = spans.find((span) => span.name === "outer");
    const inner = spans.find((span) => span.name === "inner");
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
  });

  it("records exceptions, sets error status and rethrows", async () => {
    const exporter = initMemoryTelemetry();
    await expect(
      withSpan("test", "failing", { kind: SpanKind.INTERNAL }, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const span = exporter.getFinishedSpans().find((finished) => finished.name === "failing");
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.status.message).toBe("boom");
    expect(span?.events.some((event) => event.name === "exception")).toBe(true);
  });
});

describe("activeTraceContext", () => {
  it("is present inside a span and absent outside one", async () => {
    initMemoryTelemetry();
    expect(activeTraceContext()).toBeUndefined();
    let inside: { trace_id: string; span_id: string } | undefined;
    await withSpan("test", "active", {}, () => {
      inside = activeTraceContext();
    });
    expect(inside?.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(inside?.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(activeTraceContext()).toBeUndefined();
  });
});

import { randomBytes } from "node:crypto";
import {
  type Attributes,
  type Context,
  context,
  isSpanContextValid,
  type Link,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

export type TelemetryHandle = { shutdown(): Promise<void> };
export type InitTelemetryOptions = {
  service: string;
  endpoint?: string | undefined;
  spanProcessor?: SpanProcessor;
};

export function resolveOtlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

export function initTelemetry(opts: InitTelemetryOptions): TelemetryHandle {
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  const endpoint = (opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT)?.trim();
  const spanProcessors = opts.spanProcessor
    ? [opts.spanProcessor]
    : endpoint
      ? [new BatchSpanProcessor(new OTLPTraceExporter({ url: resolveOtlpTracesUrl(endpoint) }))]
      : [];
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: opts.service }),
    spanProcessors,
  });
  provider.register();
  return { shutdown: () => provider.shutdown() };
}

export function parseTraceId(traceParent: string | null | undefined): string | null {
  if (!traceParent) return null;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(traceParent);
  if (!match) return null;
  const traceId = match[1]?.toLowerCase();
  const spanId = match[2]?.toLowerCase();
  if (!traceId || !spanId || /^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return traceId;
}

export function contextFromTraceParent(traceParent: string | null | undefined): Context {
  if (traceParent && parseTraceId(traceParent)) {
    return propagation.extract(ROOT_CONTEXT, { traceparent: traceParent.toLowerCase() });
  }
  return context.active();
}

export function activeTraceContext(): { trace_id: string; span_id: string } | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) return undefined;
  return { trace_id: spanContext.traceId, span_id: spanContext.spanId };
}

function randomNonZeroHex(bytes: number): string {
  let hex = "";
  do {
    hex = randomBytes(bytes).toString("hex");
  } while (/^0+$/.test(hex));
  return hex;
}

export function createRunTraceParent(attributes?: Attributes): { traceParent: string; traceId: string } {
  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  const links: Link[] =
    activeSpanContext && isSpanContextValid(activeSpanContext) ? [{ context: activeSpanContext }] : [];
  const span = trace.getTracer("cloud-agents").startSpan(
    "run.create",
    {
      ...(attributes ? { attributes } : {}),
      ...(links.length > 0 ? { links } : {}),
    },
    ROOT_CONTEXT,
  );
  const carrier: Record<string, string> = {};
  propagation.inject(trace.setSpan(ROOT_CONTEXT, span), carrier);
  span.end();
  if (carrier.traceparent && parseTraceId(carrier.traceparent)) {
    return { traceParent: carrier.traceparent, traceId: span.spanContext().traceId };
  }
  const traceId = randomNonZeroHex(16);
  const spanId = randomNonZeroHex(8);
  return { traceParent: `00-${traceId}-${spanId}-01`, traceId };
}

export async function withSpan<T>(
  tracerName: string,
  spanName: string,
  opts: {
    parentTraceParent?: string | null;
    linkTraceParents?: readonly (string | null | undefined)[];
    attributes?: Attributes;
    kind?: SpanKind;
  },
  fn: (span: Span) => Promise<T> | T,
): Promise<T> {
  const parentContext =
    opts.parentTraceParent && parseTraceId(opts.parentTraceParent)
      ? contextFromTraceParent(opts.parentTraceParent)
      : context.active();
  const links: Link[] = [];
  if (opts.linkTraceParents) {
    const seen = new Set<string>();
    for (const tp of opts.linkTraceParents) {
      if (!tp || seen.has(tp) || !parseTraceId(tp)) continue;
      seen.add(tp);
      const sc = trace.getSpanContext(contextFromTraceParent(tp));
      if (sc && isSpanContextValid(sc)) links.push({ context: sc });
    }
  }
  return trace.getTracer(tracerName).startActiveSpan(
    spanName,
    {
      kind: opts.kind ?? SpanKind.INTERNAL,
      ...(opts.attributes ? { attributes: opts.attributes } : {}),
      ...(links.length > 0 ? { links } : {}),
    },
    parentContext,
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

export type { Attributes, Context, Span } from "@opentelemetry/api";
export { SpanKind, SpanStatusCode } from "@opentelemetry/api";
export type { SpanProcessor } from "@opentelemetry/sdk-trace-base";

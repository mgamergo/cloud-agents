import { performance } from "node:perf_hooks";
import { Counter, createTerminalRunCounter, Gauge, Histogram, type MetricsRegistry } from "@ca/server-kit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type ApiMetrics = ReturnType<typeof createApiMetrics>;
type StatusClass = "2xx" | "3xx" | "4xx" | "5xx";

/** Creates the API's low-cardinality Prometheus series. */
export function createApiMetrics(metrics: MetricsRegistry, opts?: { watchedRunCount?: () => number }) {
  const registers = [metrics.registry];
  const tailerWatchedRuns = new Gauge({
    name: "ca_api_tailer_watched_runs",
    help: "Runs currently watched by the API tailer",
    registers,
    collect() {
      this.set(opts?.watchedRunCount?.() ?? 0);
    },
  });
  return {
    httpRequests: new Counter({
      name: "ca_http_requests_total",
      help: "HTTP requests by method, route and status class",
      labelNames: ["method", "route", "status_class"] as const,
      registers,
    }),
    httpRequestDuration: new Histogram({
      name: "ca_http_request_duration_seconds",
      help: "HTTP request duration by method, route and status class",
      labelNames: ["method", "route", "status_class"] as const,
      registers,
    }),
    sseConnections: new Gauge({
      name: "ca_api_sse_connections",
      help: "Open SSE connections by stream kind",
      labelNames: ["kind"] as const,
      registers,
    }),
    rateLimited: new Counter({
      name: "ca_api_rate_limited_total",
      help: "Rate-limited API requests by limiter kind",
      labelNames: ["kind"] as const,
      registers,
    }),
    tailerWatchedRuns,
    tailerOverflows: new Counter({
      name: "ca_api_tailer_overflows_total",
      help: "Run tailer subscriptions closed after exceeding their buffer budget",
      registers,
    }),
    statusBusReconnects: new Counter({
      name: "ca_api_status_bus_reconnects_total",
      help: "Postgres status bus reconnections",
      registers,
    }),
    runsTerminal: createTerminalRunCounter(metrics),
  };
}

/** Records request count and duration for application routes, excluding operational scrape endpoints. */
export function instrumentHttpRequests(app: FastifyInstance, metrics: ApiMetrics): void {
  const startedAt = new WeakMap<object, number>();
  const operational = (url: string) => ["/healthz", "/readyz", "/metrics"].includes(url);
  app.addHook("onRequest", async (request) => {
    if (!operational(request.url.split("?", 1)[0] ?? request.url)) startedAt.set(request, performance.now());
  });
  app.addHook("onResponse", async (request, reply) => {
    const started = startedAt.get(request);
    if (started !== undefined) recordHttpRequest(metrics, request, reply, started);
  });
}

export function statusClass(statusCode: number): StatusClass {
  if (statusCode < 300) return "2xx";
  if (statusCode < 400) return "3xx";
  if (statusCode < 500) return "4xx";
  return "5xx";
}

export function recordHttpRequest(
  metrics: ApiMetrics,
  request: FastifyRequest,
  reply: FastifyReply,
  startedAt: number,
): void {
  const labels = {
    method: request.method,
    route: request.routeOptions.url ?? "unmatched",
    status_class: statusClass(reply.statusCode),
  };
  metrics.httpRequests.inc(labels);
  metrics.httpRequestDuration.observe(labels, (performance.now() - startedAt) / 1000);
}

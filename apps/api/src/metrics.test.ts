import { createMetricsRegistry } from "@ca/server-kit";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { createApiMetrics, instrumentHttpRequests, statusClass } from "./metrics.ts";

it("records HTTP, SSE, rate-limit and tailer metrics with low-cardinality labels", async () => {
  const registry = createMetricsRegistry("api-test");
  const metrics = createApiMetrics(registry, { watchedRunCount: () => 3 });
  const app = Fastify();
  instrumentHttpRequests(app, metrics);
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/v1/config", async () => ({ ok: true }));

  try {
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/v1/config" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/missing" })).statusCode).toBe(404);
    metrics.sseConnections.inc({ kind: "run" });
    metrics.sseConnections.inc({ kind: "task" });
    metrics.sseConnections.dec({ kind: "task" });
    metrics.rateLimited.inc({ kind: "write" });
    metrics.rateLimited.inc({ kind: "sse" });
    metrics.tailerOverflows.inc();
    metrics.statusBusReconnects.inc();

    const text = await registry.metrics();
    expect(text).toContain(
      'ca_http_requests_total{method="GET",route="/v1/config",status_class="2xx",service="api-test"} 1',
    );
    expect(text).toContain(
      'ca_http_request_duration_seconds_count{service="api-test",method="GET",route="/v1/config",status_class="2xx"} 1',
    );
    expect(text).toContain(
      'ca_http_requests_total{method="GET",route="unmatched",status_class="4xx",service="api-test"} 1',
    );
    expect(text).not.toContain('route="/healthz"');
    expect(text).toContain('ca_api_sse_connections{kind="run",service="api-test"} 1');
    expect(text).toContain('ca_api_sse_connections{kind="task",service="api-test"} 0');
    expect(text).toContain('ca_api_rate_limited_total{kind="write",service="api-test"} 1');
    expect(text).toContain('ca_api_rate_limited_total{kind="sse",service="api-test"} 1');
    expect(text).toContain('ca_api_tailer_watched_runs{service="api-test"} 3');
    expect(text).toContain('ca_api_tailer_overflows_total{service="api-test"} 1');
    expect(text).toContain('ca_api_status_bus_reconnects_total{service="api-test"} 1');
    expect(text).not.toMatch(/runId|taskId|ownerId|repo/);
  } finally {
    await app.close();
  }
});

it("maps response statuses to classes", () => {
  expect(statusClass(204)).toBe("2xx");
  expect(statusClass(302)).toBe("3xx");
  expect(statusClass(429)).toBe("4xx");
  expect(statusClass(500)).toBe("5xx");
});

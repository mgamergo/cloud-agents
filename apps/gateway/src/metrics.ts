import { Counter, createTerminalRunCounter, Gauge, Histogram, type MetricsRegistry } from "@ca/server-kit";

export type GatewayMetricSnapshot = { activeConnections: number; progressDirtyRuns: number };

export function createGatewayMetrics(registry: MetricsRegistry, snapshot?: () => GatewayMetricSnapshot) {
  const connectionsActive = new Gauge({
    name: "ca_gateway_connections_active",
    help: "Active sandbox WebSocket connections",
    registers: [registry.registry],
    collect() {
      this.set(snapshot?.().activeConnections ?? 0);
    },
  });
  const eventsIngested = new Counter({
    name: "ca_gateway_events_ingested_total",
    help: "Run events accepted into Redis",
    labelNames: ["type"] as const,
    registers: [registry.registry],
  });
  const redisAppendDuration = new Histogram({
    name: "ca_gateway_redis_append_duration_seconds",
    help: "Redis run event append latency",
    registers: [registry.registry],
  });
  const artifactsUploaded = new Counter({
    name: "ca_gateway_artifacts_uploaded_total",
    help: "Artifact upload responses by kind and status class",
    labelNames: ["kind", "status"] as const,
    registers: [registry.registry],
  });
  const artifactBytes = new Counter({
    name: "ca_gateway_artifact_bytes_total",
    help: "Artifact bytes accepted by the gateway",
    labelNames: ["kind"] as const,
    registers: [registry.registry],
  });
  const progressDirtyRuns = new Gauge({
    name: "ca_gateway_progress_dirty_runs",
    help: "Runs with progress waiting to be flushed",
    registers: [registry.registry],
    collect() {
      this.set(snapshot?.().progressDirtyRuns ?? 0);
    },
  });
  const progressFlushErrors = new Counter({
    name: "ca_gateway_progress_flush_errors_total",
    help: "Progress flush failures",
    registers: [registry.registry],
  });
  const runsTerminal = createTerminalRunCounter(registry);
  return {
    connectionsActive,
    eventsIngested,
    redisAppendDuration,
    artifactsUploaded,
    artifactBytes,
    progressDirtyRuns,
    progressFlushErrors,
    runsTerminal,
  };
}

export type GatewayMetrics = ReturnType<typeof createGatewayMetrics>;

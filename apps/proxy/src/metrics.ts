import { Counter, createTerminalRunCounter, Histogram, type MetricsRegistry } from "@ca/server-kit";

const LLM_DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];
const LLM_TTFT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export type ProxyMetrics = ReturnType<typeof createProxyMetrics>;
export type StatusClass = "2xx" | "3xx" | "4xx" | "5xx";

export function statusClass(statusCode: number): StatusClass {
  if (statusCode < 300) return "2xx";
  if (statusCode < 400) return "3xx";
  if (statusCode < 500) return "4xx";
  return "5xx";
}

/** Creates the proxy's low-cardinality Prometheus series. Run IDs and repositories are never labels. */
export function createProxyMetrics(metrics: MetricsRegistry) {
  const registers = [metrics.registry];
  return {
    llmRequests: new Counter({
      name: "ca_proxy_llm_requests_total",
      help: "Model proxy requests by model, status class and mode",
      labelNames: ["model", "status_class", "mode"] as const,
      registers,
    }),
    llmDuration: new Histogram({
      name: "ca_proxy_llm_duration_seconds",
      help: "Model proxy request duration by model and mode",
      labelNames: ["model", "mode"] as const,
      buckets: LLM_DURATION_BUCKETS,
      registers,
    }),
    llmTtft: new Histogram({
      name: "ca_proxy_llm_ttft_seconds",
      help: "Model proxy time to first token by model and mode",
      labelNames: ["model", "mode"] as const,
      buckets: LLM_TTFT_BUCKETS,
      registers,
    }),
    tokens: new Counter({
      name: "ca_proxy_tokens_total",
      help: "Model tokens metered by the proxy",
      labelNames: ["model", "kind"] as const,
      registers,
    }),
    costUsd: new Counter({
      name: "ca_proxy_cost_usd_total",
      help: "Estimated model cost metered by the proxy",
      labelNames: ["model"] as const,
      registers,
    }),
    budgetExceeded: new Counter({
      name: "ca_proxy_budget_exceeded_total",
      help: "Model calls rejected because the run token budget was exhausted",
      registers,
    }),
    runsTerminal: createTerminalRunCounter(metrics),
    stagingRejected: new Counter({
      name: "ca_proxy_staging_rejected_total",
      help: "Requests rejected because body staging capacity was busy",
      labelNames: ["kind"] as const,
      registers,
    }),
    unrecordedShutdownUsage: new Counter({
      name: "ca_proxy_unrecorded_shutdown_usage_total",
      help: "Model calls still pending when the proxy finished shutdown",
      registers,
    }),
    gitRequests: new Counter({
      name: "ca_proxy_git_requests_total",
      help: "Git proxy requests by service and status class",
      labelNames: ["service", "status_class"] as const,
      registers,
    }),
    gitDuration: new Histogram({
      name: "ca_proxy_git_duration_seconds",
      help: "Git proxy request duration by service",
      labelNames: ["service"] as const,
      registers,
    }),
  };
}

import { Counter, collectDefaultMetrics, Gauge, Registry } from "prom-client";

export type PoolStatsSource = {
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
};

export type MetricsRegistry = {
  readonly registry: Registry;
  readonly contentType: string;
  metrics(): Promise<string>;
  registerPool(pool: PoolStatsSource, poolName: string): void;
};

export function createTerminalRunCounter(metrics: MetricsRegistry): Counter<"status" | "error_code"> {
  return new Counter({
    name: "ca_runs_terminal_total",
    help: "Runs reaching a terminal status",
    labelNames: ["status", "error_code"] as const,
    registers: [metrics.registry],
  });
}

export function createMetricsRegistry(
  service: string,
  opts?: { collectDefaults?: boolean },
): MetricsRegistry {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  if (opts?.collectDefaults === true) collectDefaultMetrics({ register: registry });

  const pools: { pool: PoolStatsSource; poolName: string }[] = [];
  let poolGauge: Gauge<"pool" | "state"> | undefined;
  const registerPool = (pool: PoolStatsSource, poolName: string): void => {
    pools.push({ pool, poolName });
    if (poolGauge) return;
    poolGauge = new Gauge({
      name: "ca_pg_pool_connections",
      help: "Postgres connection pool counts by state",
      labelNames: ["pool", "state"] as const,
      registers: [registry],
      collect() {
        this.reset();
        for (const entry of pools) {
          this.set({ pool: entry.poolName, state: "total" }, entry.pool.totalCount);
          this.set({ pool: entry.poolName, state: "idle" }, entry.pool.idleCount);
          this.set({ pool: entry.poolName, state: "waiting" }, entry.pool.waitingCount);
        }
      },
    });
  };

  return {
    registry,
    contentType: registry.contentType,
    metrics: () => registry.metrics(),
    registerPool,
  };
}

export { Counter, Gauge, Histogram, Registry } from "prom-client";

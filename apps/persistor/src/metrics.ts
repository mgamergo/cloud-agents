import { Counter, Gauge, Histogram, type MetricsRegistry } from "@ca/server-kit";

export function createPersistorMetrics(registry: MetricsRegistry) {
  const eventsPersisted = new Counter({
    name: "ca_persistor_events_persisted_total",
    help: "Run events durably persisted or confirmed already present",
    registers: [registry.registry],
  });
  const batchSize = new Histogram({
    name: "ca_persistor_batch_size",
    help: "Entries handled in each persistence batch",
    buckets: [1, 5, 25, 100, 250, 500],
    registers: [registry.registry],
  });
  const insertDuration = new Histogram({
    name: "ca_persistor_insert_duration_seconds",
    help: "Postgres run event insert latency",
    registers: [registry.registry],
  });
  const fallbackInserts = new Counter({
    name: "ca_persistor_fallback_inserts_total",
    help: "Individual fallback insert outcomes after a bulk data error",
    labelNames: ["outcome"] as const,
    registers: [registry.registry],
  });
  const reclaimed = new Counter({
    name: "ca_persistor_reclaimed_total",
    help: "Pending stream entries reclaimed from idle consumers",
    registers: [registry.registry],
  });
  const dlq = new Counter({
    name: "ca_persistor_dlq_total",
    help: "Entries sent to the persistence dead-letter stream",
    labelNames: ["reason"] as const,
    registers: [registry.registry],
  });
  const pendingEntries = new Gauge({
    name: "ca_persistor_pending_entries",
    help: "Pending entries in each persistence stream",
    labelNames: ["stream"] as const,
    registers: [registry.registry],
  });
  return { eventsPersisted, batchSize, insertDuration, fallbackInserts, reclaimed, dlq, pendingEntries };
}

export type PersistorMetrics = ReturnType<typeof createPersistorMetrics>;

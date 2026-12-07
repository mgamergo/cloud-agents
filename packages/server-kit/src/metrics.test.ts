import { describe, expect, it } from "vitest";
import { createMetricsRegistry } from "./metrics.ts";

describe("createMetricsRegistry", () => {
  it("creates isolated registries with no default collectors unless requested", async () => {
    const first = createMetricsRegistry("first");
    const second = createMetricsRegistry("second");
    expect(first.registry).not.toBe(second.registry);
    expect((await first.metrics()).trim()).toBe("");
    expect((await second.metrics()).trim()).toBe("");
  });

  it("collects live pool gauges with service, pool and state labels", async () => {
    const metrics = createMetricsRegistry("api");
    const primary = { totalCount: 10, idleCount: 6, waitingCount: 2 };
    const worker = { totalCount: 4, idleCount: 4, waitingCount: 0 };
    metrics.registerPool(primary, "primary");
    metrics.registerPool(worker, "worker");

    const text = await metrics.metrics();
    expect(text).toContain("# HELP ca_pg_pool_connections Postgres connection pool counts by state");
    expect(text).toContain('ca_pg_pool_connections{pool="primary",state="total",service="api"} 10');
    expect(text).toContain('ca_pg_pool_connections{pool="primary",state="idle",service="api"} 6');
    expect(text).toContain('ca_pg_pool_connections{pool="primary",state="waiting",service="api"} 2');
    expect(text).toContain('ca_pg_pool_connections{pool="worker",state="total",service="api"} 4');

    primary.idleCount = 3;
    const updated = await metrics.metrics();
    expect(updated).toContain('ca_pg_pool_connections{pool="primary",state="idle",service="api"} 3');
  });

  it("can opt into process default metrics", async () => {
    const metrics = createMetricsRegistry("api", { collectDefaults: true });
    const text = await metrics.metrics();
    expect(text).toContain("process_cpu_user_seconds_total");
    expect(text).toContain('service="api"');
  });
});

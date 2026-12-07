import type { RunEvent } from "@ca/contracts";
import type { Pool } from "@ca/db";
import {
  createLogger,
  createMetricsRegistry,
  initTelemetry,
  keys,
  PERSIST_GROUP,
  type Redis,
} from "@ca/server-kit";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@ca/server-kit/testing";
import { describe, expect, it, vi } from "vitest";
import { Persistor } from "./persistor.ts";

const RUN_ID = "01932c9f-8c18-7ac1-9f70-a7f0ec98b401";

type MultiChain = { xack(): MultiChain; xdel(): MultiChain; exec(): Promise<[null, number][]> };

type RedisDouble = {
  xreadgroup: ReturnType<typeof vi.fn>;
  xautoclaim: ReturnType<typeof vi.fn>;
  xpending: ReturnType<typeof vi.fn>;
  xadd: ReturnType<typeof vi.fn>;
  xgroup: ReturnType<typeof vi.fn>;
  multi: () => MultiChain;
};

function testLogger() {
  const log = createLogger("persistor-observability-test");
  log.level = "silent";
  return log;
}

function event(seq: number, message = "good"): RunEvent {
  return {
    runId: RUN_ID,
    seq,
    ts: new Date().toISOString(),
    type: "log",
    ephemeral: false,
    payload: { level: "info", message },
  };
}

function entry(id: string, value: RunEvent | string): [string, string[]] {
  return [id, ["data", typeof value === "string" ? value : JSON.stringify(value)]];
}

function redisDouble(): RedisDouble {
  const chain: MultiChain = {
    xack: () => chain,
    xdel: () => chain,
    exec: async () => [
      [null, 1],
      [null, 1],
    ],
  };
  return {
    xreadgroup: vi.fn(async () => null),
    xautoclaim: vi.fn(async () => ["0-0", []]),
    xpending: vi.fn(async () => [0, null, null, []]),
    xadd: vi.fn(async () => "1-0"),
    xgroup: vi.fn(async () => "OK"),
    multi: () => chain,
  };
}

function createPersistor(redis: RedisDouble, pool: Pool, registry = createMetricsRegistry("persistor-test")) {
  const persistor = new Persistor({
    redis: redis as unknown as Redis,
    pool,
    log: testLogger(),
    consumer: "test-consumer",
    options: { blockMs: 1, claimIdleMs: 0, maxDeliveries: 2, batchSize: 500 },
    metrics: registry,
  });
  return { persistor, registry };
}

function metricLine(text: string, name: string, label?: string): string | undefined {
  return text
    .split("\n")
    .find((line) => line.startsWith(`${name}{`) && (label === undefined || line.includes(label)));
}

describe("persistor observability", () => {
  it("records batch size, insert latency, persisted events, fallback inserts, and malformed DLQ entries", async () => {
    const redis = redisDouble();
    redis.xreadgroup.mockResolvedValueOnce([
      ["persist:0", [entry("1-0", event(1)), entry("2-0", "{not json")]],
    ]);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("unnest")) throw Object.assign(new Error("bad row"), { code: "22P02" });
      return { rows: [] };
    });
    const pool = { query } as unknown as Pool;
    const { persistor, registry } = createPersistor(redis, pool);

    expect(await persistor.readOnce()).toBe(2);

    const text = await registry.metrics();
    expect(metricLine(text, "ca_persistor_batch_size_count")?.endsWith(" 1")).toBe(true);
    expect(metricLine(text, "ca_persistor_batch_size_sum")?.endsWith(" 2")).toBe(true);
    expect(metricLine(text, "ca_persistor_insert_duration_seconds_count")?.endsWith(" 1")).toBe(true);
    expect(metricLine(text, "ca_persistor_events_persisted_total")?.endsWith(" 1")).toBe(true);
    expect(metricLine(text, "ca_persistor_fallback_inserts_total", 'outcome="acked"')?.endsWith(" 1")).toBe(
      true,
    );
    expect(metricLine(text, "ca_persistor_dlq_total", 'reason="malformed"')?.endsWith(" 1")).toBe(true);
  });

  it("records rejected fallback inserts, reclaimed entries, max-delivery DLQ entries, and pending gauges", async () => {
    const redis = redisDouble();
    const entries = [entry("3-0", event(3, "good")), entry("4-0", event(4, "bad"))];
    redis.xautoclaim.mockImplementation(async (stream: string) =>
      stream === keys.persist(0) ? ["0-0", entries] : ["0-0", []],
    );
    redis.xpending.mockImplementation(async (stream: string, group: string, start?: string) => {
      expect(group).toBe(PERSIST_GROUP);
      if (start !== undefined) return [["4-0", "test-consumer", 0, 3]];
      return [stream === keys.persist(0) ? 7 : 0, null, null, []];
    });
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("unnest")) throw Object.assign(new Error("bad batch"), { code: "22P02" });
      if (params?.[1] === 4) throw Object.assign(new Error("bad row"), { code: "22P02" });
      return { rows: [] };
    });
    const pool = { query } as unknown as Pool;
    const { persistor, registry } = createPersistor(redis, pool);

    expect(await persistor.reclaimOnce()).toBe(2);

    const text = await registry.metrics();
    expect(metricLine(text, "ca_persistor_reclaimed_total")?.endsWith(" 2")).toBe(true);
    expect(metricLine(text, "ca_persistor_fallback_inserts_total", 'outcome="acked"')?.endsWith(" 1")).toBe(
      true,
    );
    expect(
      metricLine(text, "ca_persistor_fallback_inserts_total", 'outcome="rejected"')?.endsWith(" 1"),
    ).toBe(true);
    expect(metricLine(text, "ca_persistor_dlq_total", 'reason="max_deliveries"')?.endsWith(" 1")).toBe(true);
    expect(metricLine(text, "ca_persistor_pending_entries", 'stream="persist:0"')?.endsWith(" 7")).toBe(true);
    expect(metricLine(text, "ca_persistor_pending_entries", 'stream="persist:1"')?.endsWith(" 0")).toBe(true);
  });

  it("emits a batch persistence span linked to the events' run traces", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = initTelemetry({
      service: "persistor-test",
      spanProcessor: new SimpleSpanProcessor(exporter),
    });
    try {
      const traceId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      const traceParent = `00-${traceId}-0123456789abcdef-01`;
      const redis = redisDouble();
      redis.xreadgroup.mockResolvedValueOnce([
        [
          "persist:0",
          [
            ["1-0", ["data", JSON.stringify(event(1)), "traceparent", traceParent]],
            ["2-0", ["data", JSON.stringify(event(2)), "traceparent", traceParent]],
          ],
        ],
      ]);
      const pool = { query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool;
      const { persistor } = createPersistor(redis, pool);

      expect(await persistor.readOnce()).toBe(2);

      const span = exporter.getFinishedSpans().find((s) => s.name === "persistor.insert_batch");
      expect(span).toBeDefined();
      expect(span?.links).toHaveLength(1);
      expect(span?.links[0]?.context.traceId).toBe(traceId);
    } finally {
      await telemetry.shutdown();
    }
  });
});

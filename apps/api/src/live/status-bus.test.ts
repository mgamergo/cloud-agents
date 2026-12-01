import { EventEmitter } from "node:events";
import { createLogger } from "@ca/server-kit";
import { afterEach, expect, it, vi } from "vitest";
import { StatusBus } from "./status-bus.ts";

const { configure, connect, query, end } = vi.hoisted(() => ({
  configure: vi.fn(),
  connect: vi.fn<() => Promise<void>>(),
  query: vi.fn<(sql: string) => Promise<void>>(),
  end: vi.fn<() => Promise<void>>(),
}));

vi.mock("pg", async (importOriginal) => ({
  default: {
    ...(await importOriginal<typeof import("pg")>()).default,
    Client: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        configure(options);
      }
      connect = connect;
      query = query;
      end = end;
    },
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each(["connect", "LISTEN"])("closes and retries the status listener after a %s timeout", async (step) => {
  vi.useFakeTimers();
  connect.mockResolvedValue(undefined);
  query.mockResolvedValue(undefined);
  end.mockResolvedValue(undefined);
  (step === "connect" ? connect : query).mockRejectedValueOnce(new Error("timed out"));
  if (step === "connect") connect.mockRejectedValueOnce(new Error("ENOTFOUND"));

  const log = createLogger("test");
  log.level = "silent";
  const warn = vi.spyOn(log, "warn");
  const bus = new StatusBus("postgres://unused", log);
  const reconnected = vi.fn();
  bus.onReconnect(reconnected);
  try {
    await bus.start();
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      connectionString: "postgres://unused",
      application_name: "api-status",
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    expect(end).toHaveBeenCalledTimes(1);
    expect(reconnected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    if (step === "connect") {
      expect(reconnected).not.toHaveBeenCalled();
      expect(warn).toHaveBeenLastCalledWith(
        expect.objectContaining({ retryInMs: 2000 }),
        "postgres listener disconnected; retrying",
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(connect).toHaveBeenCalledTimes(3);
    }
    expect(query).toHaveBeenLastCalledWith('LISTEN "run_status"');
    expect(reconnected).toHaveBeenCalledTimes(1);
  } finally {
    await bus.stop();
  }
});

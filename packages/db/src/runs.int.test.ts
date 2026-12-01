import { createConnection, createServer, type Socket } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PostgresListener } from "./listener.ts";
import { migrate } from "./migrate.ts";
import { createPool, withTx } from "./pool.ts";
import { getRun, transition } from "./runs.ts";
import { seedRun, startTestDb, type TestDb } from "./testing.ts";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db?.stop();
});

describe("migrations", () => {
  it("are idempotent and safe to run concurrently", async () => {
    const results = await Promise.all([migrate(db.pool), migrate(db.pool), migrate(db.pool)]);
    expect(results.flat()).toEqual([]);
  });
});

it("discards a transaction connection terminated between queries and keeps serving queries", async () => {
  await expect(
    withTx(db.pool, async (tx) => {
      const { rows } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const killed = await db.pool.query("SELECT pg_terminate_backend($1, 1000) AS terminated", [
        rows[0]?.pid,
      ]);
      expect(killed.rows).toEqual([{ terminated: true }]);
    }),
  ).rejects.toThrow(/terminating connection due to administrator command|connection terminated/i);
  expect((await db.pool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
});

it("times out a stalled pooled query and replaces its connection", async () => {
  const pool = createPool(db.url, { max: 1, queryTimeoutMs: 500 });
  try {
    const { rows } = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await expect(pool.query("SELECT pg_sleep(5)")).rejects.toThrow("Query read timeout");
    const next = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect(next.rows).toHaveLength(1);
    expect(next.rows[0]?.pid).not.toEqual(rows[0]?.pid);
  } finally {
    await pool.end();
  }
});

it("reconnects and receives notifications after a terminated backend and a stalled reconnect", async () => {
  const databaseUrl = new URL(db.url);
  const sockets = new Set<Socket>();
  let stall = false;
  const proxy = createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    if (stall) return;
    const upstream = createConnection(Number(databaseUrl.port), databaseUrl.hostname);
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  const port = await new Promise<number>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      const addr = proxy.address();
      if (addr && typeof addr !== "string") resolve(addr.port);
      else reject(new Error("Postgres test proxy is not listening on TCP"));
    });
  });
  const proxyUrl = new URL(databaseUrl);
  proxyUrl.hostname = "127.0.0.1";
  proxyUrl.port = String(port);
  const onSubscribed = vi.fn();
  const onNotify = vi.fn();
  const warn = vi.fn();
  const listener = new PostgresListener({
    databaseUrl: proxyUrl.href,
    name: "test-reconnecting-listener",
    channels: ["run_queued", "run_cancel"],
    log: { warn, info: vi.fn() },
    onSubscribed,
    onNotify,
  });
  try {
    await listener.start();
    expect(onSubscribed.mock.calls).toEqual([[false]]);
    stall = true;
    const terminated = await db.pool.query(
      "SELECT pg_terminate_backend(pid, 1000) AS terminated FROM pg_stat_activity WHERE application_name = $1",
      ["test-reconnecting-listener"],
    );
    expect(terminated.rows).toEqual([{ terminated: true }]);
    await expect.poll(() => warn.mock.calls.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    stall = false;
    await expect.poll(() => onSubscribed.mock.calls, { timeout: 5000 }).toEqual([[false], [true]]);
    await db.pool.query("SELECT pg_notify('run_queued', 'queued'), pg_notify('run_cancel', 'cancelled')");
    await expect
      .poll(() => onNotify.mock.calls)
      .toEqual([
        ["run_queued", "queued"],
        ["run_cancel", "cancelled"],
      ]);
  } finally {
    try {
      await listener.stop();
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
});

describe("transition (compare-and-set)", () => {
  it("moves a run along a legal edge and stamps finished_at on terminal states", async () => {
    const { runId } = await seedRun(db.pool);
    const claimed = await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w1" } });
    expect(claimed?.status).toBe("PROVISIONING");
    const failed = await transition(db.pool, {
      runId,
      to: "FAILED",
      workerId: "w1",
      set: { errorCode: "sandbox_lost" },
    });
    expect(failed?.status).toBe("FAILED");
    expect(failed?.finishedAt).toBeInstanceOf(Date);
    expect(failed?.leaseExpiresAt).toBeNull();
  });

  it("returns null when the run is not in an allowed source state", async () => {
    const { runId } = await seedRun(db.pool);
    expect(await transition(db.pool, { runId, to: "SUCCEEDED" })).toBeNull();
    expect((await getRun(db.pool, runId))?.status).toBe("QUEUED");
  });

  it("is fenced by worker_id: a stale owner cannot write", async () => {
    const { runId } = await seedRun(db.pool);
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "new-owner" } });
    expect(await transition(db.pool, { runId, to: "FAILED", workerId: "old-owner" })).toBeNull();
    expect((await getRun(db.pool, runId))?.status).toBe("PROVISIONING");
  });

  it("lets exactly one of two racing writers win", async () => {
    const { runId } = await seedRun(db.pool);
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
    await transition(db.pool, { runId, to: "RUNNING" });
    // The user cancels in the same instant the agent finishes.
    const [cancel, finish] = await Promise.all([
      transition(db.pool, { runId, to: "CANCELLING" }),
      transition(db.pool, { runId, to: "FINALIZING" }),
    ]);
    expect([cancel, finish].filter(Boolean)).toHaveLength(1);
  });

  it("publishes status changes on NOTIFY channels", async () => {
    const listener = new pg.Client({ connectionString: db.url });
    await listener.connect();
    const got: { channel: string; payload: string | undefined }[] = [];
    listener.on("notification", (n) => got.push({ channel: n.channel, payload: n.payload }));
    await listener.query("LISTEN run_status");
    await listener.query("LISTEN run_queued");
    await listener.query("LISTEN run_cancel");

    const { runId, taskId } = await seedRun(db.pool, { ownerId: "alice" });
    await transition(db.pool, { runId, to: "PROVISIONING", set: { workerId: "w" } });
    await transition(db.pool, { runId, to: "CANCELLING" });
    await new Promise((r) => setTimeout(r, 200));
    await listener.end();

    const mine = got.filter((n) => n.payload?.includes(runId));
    expect(mine.map((n) => n.channel)).toEqual([
      "run_status",
      "run_queued",
      "run_status",
      "run_status",
      "run_cancel",
    ]);
    expect(JSON.parse(mine[0]?.payload ?? "{}")).toEqual({
      runId,
      taskId,
      ownerId: "alice",
      status: "QUEUED",
    });
  });
});

describe("transition guards", () => {
  it("refuses an explicit source state that the state machine does not allow", async () => {
    const { runId } = await seedRun(db.pool);
    await expect(transition(db.pool, { runId, to: "RUNNING", from: ["SUCCEEDED"] })).rejects.toThrow(
      /illegal/,
    );
  });

  it("assigns lease_expires_at once even when a terminal transition also sets it", async () => {
    const { runId } = await seedRun(db.pool);
    const r = await transition(db.pool, {
      runId,
      to: "FAILED",
      set: { leaseExpiresAt: null, errorCode: "agent_error" },
    });
    expect(r?.status).toBe("FAILED");
  });
});

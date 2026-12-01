import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { objectKeys } from "@ca/contracts";
import { getRun, transition } from "@ca/db";
import { seedRun, startTestDb } from "@ca/db/testing";
import { expect, it } from "vitest";

const recoveryError = Buffer.from("SFATAL\0C57P03\0Mthe database system is starting up\0\0");
const recoveryHeader = Buffer.alloc(5);
recoveryHeader.write("E");
recoveryHeader.writeInt32BE(4 + recoveryError.length, 1);

it("keeps heartbeating and finalizes after Postgres disconnects and rejects logins", async () => {
  const db = await startTestDb();
  const upstream = new URL(db.url);
  const sockets = new Set<Socket>();
  let recovering = false;
  const proxy = createServer((client) => {
    sockets.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => sockets.delete(client));
    if (recovering) {
      client.once("data", () => client.end(Buffer.concat([recoveryHeader, recoveryError])));
      return;
    }
    const server = createConnection({ host: upstream.hostname, port: Number(upstream.port) });
    server.on("error", () => client.destroy());
    server.on("close", () => client.destroy());
    client.on("close", () => server.destroy());
    client.pipe(server).pipe(client);
  });
  const listen = async (port: number) => {
    proxy.listen(port, "127.0.0.1");
    await once(proxy, "listening");
  };
  const disconnect = async () => {
    if (!proxy.listening) return;
    const closed = new Promise<void>((resolve) => proxy.close(() => resolve()));
    for (const socket of sockets) socket.resetAndDestroy();
    await closed;
  };
  try {
    await listen(0);
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP proxy");
    const url = new URL(upstream);
    url.hostname = "127.0.0.1";
    url.port = String(address.port);

    // Publication rechecks the repo grant, so the seeded owner needs one.
    await db.pool.query(
      "INSERT INTO repo_grants (owner_id, repo_full_name, installation_id) VALUES ('user-1', 'acme/widgets', 1)",
    );
    const { runId: finalizingId } = await seedRun(db.pool);
    const { runId: runningId } = await seedRun(db.pool);
    // A Vitest worker or an IPC channel would keep unref'd timers alive.
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./fixtures/postgres-recovery-worker.ts", import.meta.url)),
        url.href,
        finalizingId,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let logs = "";
    let exit: string | undefined;
    child.stdout.on("data", (chunk: Buffer) => (logs += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (logs += chunk.toString()));
    child.once("exit", (code, signal) => {
      exit = `worker exited with code ${code}, signal ${signal}`;
    });
    const closed = once(child, "close");
    const assertAlive = () => expect(exit, `${exit}\n${logs}`).toBeUndefined();
    const waitForLog = (message: string, listener?: string) =>
      expect
        .poll(
          () =>
            exit !== undefined ||
            logs.split("\n").some((line) => line.includes(message) && (!listener || line.includes(listener))),
          { timeout: 6000 },
        )
        .toBe(true);
    const listener = '"listener":"orchestrator-runs"';

    try {
      await waitForLog("worker started");
      assertAlive();
      for (const runId of [runningId, finalizingId]) {
        await expect
          .poll(async () => (await getRun(db.pool, runId))?.sandboxId, { timeout: 6000 })
          .toBe(`fake-${runId}`);
        expect(await transition(db.pool, { runId, to: "RUNNING" })).not.toBeNull();
      }
      await disconnect();
      expect(
        await transition(db.pool, {
          runId: finalizingId,
          to: "FINALIZING",
          set: { transcriptObjectKey: objectKeys.transcript(finalizingId) },
        }),
      ).not.toBeNull();
      await waitForLog("ECONNREFUSED", listener);

      recovering = true;
      await listen(address.port);
      await waitForLog('"code":"57P03"', listener);
      // Baseline taken mid-outage (this pool bypasses the proxy), so only a post-recovery heartbeat can beat it.
      const lease = (await getRun(db.pool, runningId))?.leaseExpiresAt?.getTime();
      expect(lease).toBeDefined();
      recovering = false;

      assertAlive();
      await expect
        .poll(async () => (await getRun(db.pool, runningId))?.leaseExpiresAt?.getTime() ?? 0, {
          timeout: 6000,
        })
        .toBeGreaterThan(lease ?? 0);
      await expect
        .poll(async () => (await getRun(db.pool, finalizingId))?.status, { timeout: 6000 })
        .toBe("SUCCEEDED");
      await waitForLog("postgres listener reconnected");
      assertAlive();
    } finally {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      await closed.finally(() => clearTimeout(timeout));
    }
  } finally {
    await disconnect();
    await db.stop();
  }
});

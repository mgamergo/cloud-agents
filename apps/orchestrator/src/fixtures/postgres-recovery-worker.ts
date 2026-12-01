import { objectKeys } from "@ca/contracts";
import { createPool } from "@ca/db";
import { FakeProvider } from "@ca/sandbox-provider";
import { createLogger, MemoryBlobStore, onShutdown } from "@ca/server-kit";
import { configFromEnv } from "../config.ts";
import { Finalizer } from "../finalizer.ts";
import { Github } from "../github.ts";
import { Orchestrator } from "../orchestrator.ts";

const [databaseUrl, finalizingId] = process.argv.slice(2);
if (!databaseUrl || !finalizingId) throw new Error("expected a database URL and a run ID");
const config = configFromEnv({
  RUN_TOKEN_SECRET: "s".repeat(32),
  CLAIM_POLL_MS: "100",
  HEARTBEAT_MS: "200",
  WATCHDOG_MS: "400",
});
const log = createLogger("orchestrator");
log.level = "info";
const pool = createPool(databaseUrl, {
  onError: (err) => log.warn({ error: err.message }, "postgres idle client error"),
});
const blobs = new MemoryBlobStore();
await blobs.put(
  objectKeys.transcript(finalizingId),
  JSON.stringify({
    runId: finalizingId,
    seq: 1,
    ts: new Date().toISOString(),
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: "finished during database outage" },
  }),
);
const github = new Github({
  apiUrl: "https://example.invalid",
  gitUrl: "https://example.invalid",
  credential: () => {
    throw new Error("a run without a diff should not contact GitHub");
  },
});
const worker = new Orchestrator({
  databaseUrl,
  pool,
  config,
  log,
  provider: new FakeProvider(),
  finalizer: new Finalizer({ pool, log, blobs, github, webUrl: "https://example.invalid" }),
});
onShutdown(log).add(async () => {
  await worker.stop();
  await pool.end();
});
await worker.start();
log.info("worker started");

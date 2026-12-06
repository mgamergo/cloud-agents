import { createPool } from "@ca/db";
import { DockerProvider } from "@ca/sandbox-provider";
import { createLogger, loadEnv, onShutdown } from "@ca/server-kit";
import { z } from "zod";
import { configFromEnv } from "./config.ts";
import { finalizerFromEnv } from "./finalizer-config.ts";
import { Orchestrator } from "./orchestrator.ts";

const { DATABASE_URL: databaseUrl } = loadEnv({ DATABASE_URL: z.string().min(1) });
const config = configFromEnv();
const log = createLogger("orchestrator");
const provider = new DockerProvider({ deploymentId: config.deploymentId });
await provider.validateRuntime(config.sandbox.runtime, config.sandbox.image);
const pool = createPool(databaseUrl, {
  application: "orchestrator",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const finalizer = finalizerFromEnv(pool, log, config.sandboxEnv.agentModel);
const orchestrator = new Orchestrator({ pool, databaseUrl, provider, log, config, finalizer });

// Registered before start(): a SIGTERM during startup must still release the leases claimed so far.
onShutdown(log).add(async () => {
  await orchestrator.stop();
  await pool.end();
});
await orchestrator.start();
log.info(
  { workerId: config.workerId, deploymentId: config.deploymentId, runtime: config.sandbox.runtime },
  "orchestrator started",
);

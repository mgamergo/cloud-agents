import { createPool } from "@ca/db";
import { DockerProvider } from "@ca/sandbox-provider";
import {
  createAdminServer,
  createLogger,
  createMetricsRegistry,
  initTelemetry,
  loadEnv,
  onShutdown,
} from "@ca/server-kit";
import { z } from "zod";
import { configFromEnv } from "./config.ts";
import { finalizerFromEnv } from "./finalizer-config.ts";
import { createOrchestratorMetrics } from "./metrics.ts";
import { Orchestrator } from "./orchestrator.ts";

// Telemetry must initialize before the logger so log lines pick up trace context from the first span on.
const telemetry = initTelemetry({ service: "orchestrator" });
const { DATABASE_URL: databaseUrl } = loadEnv({ DATABASE_URL: z.string().min(1) });
const config = configFromEnv();
const log = createLogger("orchestrator");
const provider = new DockerProvider({ deploymentId: config.deploymentId });
await provider.validateRuntime(config.sandbox.runtime, config.sandbox.image);
const pool = createPool(databaseUrl, {
  application: "orchestrator",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const metrics = createMetricsRegistry("orchestrator", { collectDefaults: true });
metrics.registerPool(pool, "orchestrator");
const orchestratorMetrics = createOrchestratorMetrics(metrics, () => orchestrator.metricsSnapshot());
const finalizer = finalizerFromEnv(pool, log, config.sandboxEnv.agentModel, orchestratorMetrics);
const orchestrator = new Orchestrator({
  pool,
  databaseUrl,
  provider,
  log,
  config,
  finalizer,
  metrics: orchestratorMetrics,
});
const admin = createAdminServer({
  metrics,
  checks: [
    {
      name: "postgres",
      check: async () => {
        await pool.query("SELECT 1");
        return true;
      },
    },
    { name: "listener", check: () => orchestrator.isListenerSubscribed },
    { name: "fence", check: () => orchestrator.isFenceOpen },
  ],
  log,
});

// Registered before start(): a SIGTERM during startup must still release the leases claimed so far.
onShutdown(log).add(async () => {
  await admin.close();
  await orchestrator.stop();
  await pool.end();
  await telemetry.shutdown();
});
await admin.listen(config.adminPort);
await orchestrator.start();
log.info(
  { workerId: config.workerId, deploymentId: config.deploymentId, runtime: config.sandbox.runtime },
  "orchestrator started",
);

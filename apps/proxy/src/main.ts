import { createPool } from "@ca/db";
import { createLogger, createMetricsRegistry, initTelemetry, loadEnv, onShutdown } from "@ca/server-kit";
import { z } from "zod";
import { configFromEnv } from "./config.ts";
import { createProxy } from "./proxy.ts";

const { DATABASE_URL } = loadEnv({ DATABASE_URL: z.string().min(1) });
const config = configFromEnv();
const telemetry = initTelemetry({ service: "proxy" });
const log = createLogger("proxy");
const pool = createPool(DATABASE_URL, {
  application: "proxy",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const metrics = createMetricsRegistry("proxy", { collectDefaults: true });
metrics.registerPool(pool, "proxy");
const proxy = createProxy({ pool, config, log, metrics });
onShutdown(log).add(async () => {
  try {
    await proxy.close();
  } finally {
    try {
      await pool.end();
    } finally {
      await telemetry.shutdown();
    }
  }
});
const port = await proxy.listen(config.port);
log.info({ port, modelMode: config.modelMode }, "proxy listening");

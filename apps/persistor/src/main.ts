import { hostname } from "node:os";
import { createPool } from "@ca/db";
import {
  createAdminServer,
  createLogger,
  createMetricsRegistry,
  createRedis,
  envs,
  initTelemetry,
  loadEnv,
  onShutdown,
} from "@ca/server-kit";
import { z } from "zod";
import { Persistor } from "./persistor.ts";

const env = loadEnv({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  ADMIN_PORT: envs.port(9092),
});
const log = createLogger("persistor");
const telemetry = initTelemetry({ service: "persistor" });
const metrics = createMetricsRegistry("persistor", { collectDefaults: true });
const pool = createPool(env.DATABASE_URL, {
  application: "persistor",
  max: 5,
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
metrics.registerPool(pool, "persistor");
const redis = createRedis(env.REDIS_URL, "persistor");
const consumer = `persistor-${hostname()}-${process.pid}`;
const persistor = new Persistor({ redis, pool, log, consumer, metrics });
const ac = new AbortController();
const loop = persistor.init().then(() => {
  if (!ac.signal.aborted) return persistor.run(ac.signal);
});
const shutdown = onShutdown(log);
shutdown.add(() => telemetry.shutdown());
shutdown.add(async () => {
  ac.abort();
  try {
    await loop;
  } finally {
    redis.disconnect();
    await pool.end();
  }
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
    { name: "redis", check: async () => (await redis.ping()) === "PONG" },
    { name: "consumer", check: () => persistor.isRunning },
  ],
  log,
});
shutdown.add(() => admin.close());

log.info({ consumer }, "persistor starting");
if (!shutdown.stopping) {
  const adminPort = await admin.listen(env.ADMIN_PORT);
  log.info({ port: adminPort }, "persistor admin listening");
}
await loop;

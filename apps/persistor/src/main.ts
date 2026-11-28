import { hostname } from "node:os";
import { createPool } from "@ca/db";
import { createLogger, createRedis, loadEnv, onShutdown } from "@ca/server-kit";
import { z } from "zod";
import { Persistor } from "./persistor.ts";

const env = loadEnv({ DATABASE_URL: z.string().min(1), REDIS_URL: z.string().min(1) });
const log = createLogger("persistor");
const pool = createPool(env.DATABASE_URL, {
  application: "persistor",
  max: 5,
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const redis = createRedis(env.REDIS_URL, "persistor");
const consumer = `persistor-${hostname()}-${process.pid}`;
const persistor = new Persistor({ redis, pool, log, consumer });
await persistor.init();

const ac = new AbortController();
const loop = persistor.run(ac.signal);
const shutdown = onShutdown(log);
shutdown.add(async () => {
  ac.abort();
  await loop;
  redis.disconnect();
  await pool.end();
});

log.info({ consumer }, "persistor started");

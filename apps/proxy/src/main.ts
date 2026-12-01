import { createPool } from "@ca/db";
import { createLogger, loadEnv, onShutdown } from "@ca/server-kit";
import { z } from "zod";
import { configFromEnv } from "./config.ts";
import { createProxy } from "./proxy.ts";

const { DATABASE_URL } = loadEnv({ DATABASE_URL: z.string().min(1) });
const config = configFromEnv();
const log = createLogger("proxy");
const pool = createPool(DATABASE_URL, {
  application: "proxy",
  onError: (err) => log.error({ err }, "postgres idle client error"),
});
const proxy = createProxy({ pool, config, log });
const port = await proxy.listen(config.port);
log.info({ port, modelMode: config.modelMode }, "proxy listening");
onShutdown(log).add(async () => {
  try {
    await proxy.close();
  } finally {
    await pool.end();
  }
});

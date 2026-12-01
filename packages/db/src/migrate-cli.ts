import { migrate } from "./migrate.ts";
import { createPool } from "./pool.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const pool = createPool(url, { max: 1, application: "migrate", queryTimeoutMs: 0 });
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "schema is up to date");
} finally {
  await pool.end();
}

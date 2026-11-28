import pg from "pg";

export type Pool = pg.Pool;
export type Client = pg.PoolClient;
/** Anything that can run a query: the pool itself or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, "query">;

// bigint columns come back as strings by default. Our counters (tokens, seq) stay far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export function createPool(
  connectionString: string,
  opts: { max?: number; application?: string; onError?: (err: Error) => void } = {},
): Pool {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    application_name: opts.application ?? "cloud-agents",
    // Fail fast instead of queueing forever when Postgres is unreachable.
    connectionTimeoutMillis: 5_000,
  });
  // An idle client that loses its connection emits "error" on the pool. Without a listener, Node treats it
  // as an uncaught exception and the process dies. The pool has already discarded the broken client.
  pool.on("error", opts.onError ?? ((err) => console.error("postgres idle client error:", err.message)));
  return pool;
}

/** Runs `fn` in a transaction. Commits on success, rolls back on any throw. */
export async function withTx<T>(pool: Pool, fn: (tx: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

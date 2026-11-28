import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { v7 as uuidv7 } from "uuid";
import { migrate } from "./migrate.ts";
import { createPool, type Pool, type Queryable } from "./pool.ts";

export type TestDb = { pool: Pool; url: string; stop: () => Promise<void> };

/** Starts a throwaway Postgres in Docker and applies every migration. One per test file. */
export async function startTestDb(): Promise<TestDb> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer("postgres:18-alpine").start();
  const url = container.getConnectionUri();
  const pool = createPool(url, { max: 20, application: "test" });
  try {
    await migrate(pool);
  } catch (err) {
    await pool.end().catch(() => {});
    await container.stop().catch(() => {});
    throw err;
  }
  return {
    pool,
    url,
    stop: async () => {
      await pool.end();
      await container.stop();
    },
  };
}

/** Inserts a task with one QUEUED run. Returns both ids. */
export async function seedRun(
  q: Queryable,
  opts: { ownerId?: string; repo?: string; prompt?: string; availableAt?: Date } = {},
): Promise<{ taskId: string; runId: string }> {
  const taskId = uuidv7();
  const runId = uuidv7();
  await q.query(
    `INSERT INTO tasks (id, owner_id, repo_full_name, installation_id, prompt) VALUES ($1, $2, $3, 1, $4)`,
    [taskId, opts.ownerId ?? "user-1", opts.repo ?? "acme/widgets", opts.prompt ?? "fix the bug"],
  );
  await q.query(`INSERT INTO runs (id, task_id, available_at) VALUES ($1, $2, $3)`, [
    runId,
    taskId,
    opts.availableAt ?? new Date(Date.now() - 1000),
  ]);
  return { taskId, runId };
}

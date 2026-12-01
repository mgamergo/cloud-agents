import type { Queryable } from "./pool.ts";

export type RepoGrant = { ownerId: string; repo: string; installationId: number | string };

export function hasDevRepoAccess(ownerId: string, enableDevLogin: boolean): boolean {
  return enableDevLogin && ownerId.startsWith("dev:");
}

/** When queuing a run, keep the grant live through the caller's transaction. */
export async function hasRepoGrant(q: Queryable, grant: RepoGrant, lock = false): Promise<boolean> {
  const { rows } = await q.query(
    `SELECT 1 FROM repo_grants WHERE owner_id = $1 AND repo_full_name = $2 AND installation_id = $3
     ${lock ? "FOR KEY SHARE" : ""}`,
    [grant.ownerId, grant.repo, grant.installationId],
  );
  return rows.length !== 0;
}

export async function listRepoGrants(
  q: Queryable,
  ownerId: string,
): Promise<{ repo: string; installationId: string }[]> {
  const { rows } = await q.query<{ repo: string; installationId: string }>(
    'SELECT repo_full_name AS repo, installation_id::text AS "installationId" FROM repo_grants WHERE owner_id = $1',
    [ownerId],
  );
  return rows;
}

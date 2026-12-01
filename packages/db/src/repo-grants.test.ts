import { expect, it, vi } from "vitest";
import { createPool } from "./pool.ts";
import { hasDevRepoAccess, hasRepoGrant } from "./repo-grants.ts";

it("only lets development identities bypass grants when dev login is enabled", () => {
  expect(hasDevRepoAccess("dev:alice", true)).toBe(true);
  expect(hasDevRepoAccess("dev:alice", false)).toBe(false);
  expect(hasDevRepoAccess("oidc:alice", true)).toBe(false);
});

it("defaults to deny and binds the grant to the owner, repo, and installation", async () => {
  const pool = createPool("postgres://unused");
  const rows: object[] = [];
  const query = vi.fn(async () => ({ rows, rowCount: 0, command: "SELECT", oid: 0, fields: [] }));
  vi.spyOn(pool, "query").mockImplementation(query);
  const grant = { ownerId: "oidc:alice", repo: "acme/widgets", installationId: "12" };
  try {
    await expect(hasRepoGrant(pool, grant, true)).resolves.toBe(false);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("FOR KEY SHARE"), [
      "oidc:alice",
      "acme/widgets",
      "12",
    ]);
    query.mockResolvedValueOnce({ rows: [{}], rowCount: 1, command: "SELECT", oid: 0, fields: [] });
    await expect(hasRepoGrant(pool, grant)).resolves.toBe(true);
  } finally {
    await pool.end();
  }
});

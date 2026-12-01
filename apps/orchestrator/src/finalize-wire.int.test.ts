import { expect, it } from "vitest";
import { resultBranch, withResultCommit } from "./finalize-git.ts";
import { fixPatch, repo, testRepository, workflowPatch } from "./finalizer-test-repo.ts";

it.skipIf(process.platform === "win32")(
  "retries a pushed commit and converges on one draft through Git and REST",
  async () => {
    const server = await testRepository();
    try {
      const runId = crypto.randomUUID();
      const head = resultBranch(runId);
      const token = await server.github.token("1", repo);
      const input = {
        base: "main",
        baseSha: server.baseSha,
        patch: fixPatch,
        runId,
        createdAt: new Date(),
        remote: server.github.remote(repo),
        token,
      };
      const canWrite = async () => {};
      await withResultCommit(input, async ({ push }) => push(canWrite));
      const firstHead = await server.git("rev-parse", `refs/heads/${head}`);
      const draft = { head, base: "main", title: "Fix math", body: "Test draft" };
      const urls = await Promise.all(
        Array.from({ length: 2 }, () =>
          withResultCommit(input, async ({ push }) => {
            await push(canWrite);
            // Race two creates to exercise the mock's uniqueness and the client's 422 reconciliation.
            return server.github.create(repo, token, draft);
          }),
        ),
      );
      expect(urls[0]).toMatch(/\/pull\/\d+$/);
      expect(urls[0]).toBe(urls[1]);
      expect(await server.pulls(head)).toMatchObject([{ draft: true, html_url: urls[0] }]);
      expect(await server.git("rev-parse", `refs/heads/${head}`)).toBe(firstHead);
      expect(await server.git("show", `${head}:src/math.js`)).toContain("return a + b;");
      expect(await server.git("rev-parse", `${head}^`)).toBe(`${server.baseSha}\n`);
      const denied = crypto.randomUUID();
      await expect(
        withResultCommit({ ...input, patch: workflowPatch, runId: denied }, async ({ push }) =>
          push(canWrite),
        ),
      ).rejects.toMatchObject({ code: "policy_workflow_change" });
      expect(
        await server.git("for-each-ref", "--format=%(refname)", `refs/heads/${resultBranch(denied)}`),
      ).toBe("");
    } finally {
      await server.close();
    }
  },
);

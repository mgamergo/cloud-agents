import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { seedFixtures } from "./seed.ts";
import { createGithubMock } from "./server.ts";

const exec = promisify(execFile);
const fixtures = resolve(import.meta.dirname, "../../../fixtures");

describe.skipIf(process.platform === "win32")("GitHub mock", () => {
  it("serves a fixture over smart HTTP and preserves a pushed branch after reseeding", async () => {
    const root = await mkdtemp(join(tmpdir(), "ca-github-mock-"));
    const reposDir = join(root, "repos");
    const checkout = join(root, "checkout");
    const mock = createGithubMock({ reposDir });
    try {
      await seedFixtures(reposDir, fixtures);
      const port = await mock.listen(0);
      const url = `http://127.0.0.1:${port}/acme/sample-repo.git`;

      await exec("git", ["clone", url, checkout]);
      expect(await readFile(join(checkout, "src/math.js"), "utf8")).toBe(
        await readFile(join(fixtures, "sample-repo/src/math.js"), "utf8"),
      );
      const git = (...args: string[]) => exec("git", args, { cwd: checkout });
      await git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "Test push",
      );
      await git("push", "origin", "HEAD:refs/heads/test-branch");
      const branch = "refs/heads/test-branch";
      const pushed = await git("ls-remote", "--exit-code", "origin", branch);
      expect(pushed.stdout).toContain(branch);

      await seedFixtures(reposDir, fixtures);
      expect((await git("ls-remote", "--exit-code", "origin", branch)).stdout).toBe(pushed.stdout);
    } finally {
      try {
        if (mock.server.listening) await mock.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { seedFixtures } from "./seed.ts";
import { createGithubMock, MOCK_APP_CREDENTIAL } from "./server.ts";

const exec = promisify(execFile);
const fixtures = resolve(import.meta.dirname, "../../../fixtures");

describe.skipIf(process.platform === "win32")("GitHub mock", () => {
  it("serves a fixture over smart HTTP and preserves a pushed branch and scoped grant after restarting", async () => {
    const root = await mkdtemp(join(tmpdir(), "ca-github-mock-"));
    const reposDir = join(root, "repos");
    const checkout = join(root, "checkout");
    let mock = createGithubMock({ reposDir });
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
      await expect(git("push", "origin", "HEAD:refs/heads/test-branch")).rejects.toThrow(/403/);
      const response = await fetch(`http://127.0.0.1:${port}/app/installations/1/access_tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${MOCK_APP_CREDENTIAL}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          repositories: ["sample-repo"],
          permissions: { contents: "write", pull_requests: "write" },
        }),
      });
      expect(response.status).toBe(201);
      const { token } = z.object({ token: z.string() }).parse(await response.json());
      const auth = `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
      await expect(
        git("-c", auth, "push", url.replace("/acme/", "/other/"), "HEAD:refs/heads/test-branch"),
      ).rejects.toThrow(/403/);
      await git("-c", auth, "push", "origin", "HEAD:refs/heads/test-branch");
      const branch = "refs/heads/test-branch";
      const pushed = await git("ls-remote", "--exit-code", "origin", branch);
      expect(pushed.stdout).toContain(branch);

      await mock.close();
      await seedFixtures(reposDir, fixtures);
      mock = createGithubMock({ reposDir });
      const restartedPort = await mock.listen(0);
      const restarted = `http://127.0.0.1:${restartedPort}/acme/sample-repo.git`;
      expect((await git("ls-remote", "--exit-code", restarted, branch)).stdout).toBe(pushed.stdout);
      await git("-c", auth, "push", restarted, "HEAD:refs/heads/after-restart");
    } finally {
      try {
        if (mock.server.listening) await mock.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { seedFixtures } from "../../github-mock/src/seed.ts";
import { createGithubMock } from "../../github-mock/src/server.ts";
import { Github, MOCK_APP_CREDENTIAL } from "./github.ts";

const exec = promisify(execFile);
export const repo = "acme/sample-repo";

export async function testRepository() {
  const reposDir = await mkdtemp(join(tmpdir(), "ca-finalizer-test-"));
  const mock = createGithubMock({ reposDir });
  const close = async () => {
    try {
      if (mock.server.listening) await mock.close();
    } finally {
      await rm(reposDir, { recursive: true, force: true });
    }
  };
  try {
    await seedFixtures(reposDir, resolve(import.meta.dirname, "../../../fixtures"));
    const url = `http://127.0.0.1:${await mock.listen(0)}`;
    const github = new Github({ apiUrl: url, gitUrl: url, credential: () => MOCK_APP_CREDENTIAL });
    const git = async (...args: string[]) =>
      (await exec("git", ["--git-dir", join(reposDir, `${repo}.git`), ...args])).stdout;
    const baseSha = (await git("rev-parse", "refs/heads/main")).trim();
    return {
      baseSha,
      git,
      github,
      close,
      async pulls(branch: string): Promise<unknown> {
        const token = await github.token("1", repo);
        const query = new URLSearchParams({ head: `acme:${branch}`, state: "all", base: "main" });
        const result = await fetch(`${url}/repos/${repo}/pulls?${query}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!result.ok) {
          await result.body?.cancel();
          throw new Error("Could not inspect mock pull requests");
        }
        return result.json();
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export const fixPatch = [
  "diff --git a/src/math.js b/src/math.js",
  "--- a/src/math.js",
  "+++ b/src/math.js",
  "@@ -2,3 +2,3 @@",
  " export function add(a, b) {",
  "-  return a - b;",
  "+  return a + b;",
  " }",
  "",
].join("\n");

export const workflowPatch = [
  'diff --git "a/.github/workflow\\163/change.yml" "b/.github/workflow\\163/change.yml"',
  "new file mode 100644",
  "--- /dev/null",
  '+++ "b/.github/workflow\\163/change.yml"',
  "@@ -0,0 +1 @@",
  "+# New workflow",
  "",
].join("\n");

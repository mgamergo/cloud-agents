import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneRepo, computeDiff, WorkspaceError } from "./workspace.ts";

const exec = promisify(execFile);
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ca-workspace-"));
});

afterEach(async () => {
  // On Windows a just-killed git process can hold the directory for a moment (EBUSY).
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("workspace", () => {
  // Windows does not allow double quotes in filenames.
  it.skipIf(process.platform === "win32")("reports changed filenames without Git quoting", async () => {
    const git = (...args: string[]) =>
      exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
        cwd: root,
      });
    await git("init", "-q");
    await writeFile(path.join(root, "base.txt"), "base\n");
    await git("add", "base.txt");
    await git("commit", "-q", "-m", "init");
    const { stdout } = await git("rev-parse", "HEAD");
    const filename = 'naïve "quoted".txt';
    await writeFile(path.join(root, filename), "new\n");
    const diff = await computeDiff(root, stdout.trim());
    expect(diff?.changedFiles).toEqual([filename]);
  });

  it.each([
    [503, true],
    [404, false],
  ])("classifies clone HTTP %s retryability", async (status, retryable) => {
    const server = createServer((_req, res) => res.writeHead(status).end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test listen address");
      await expect(
        cloneRepo({
          dir: root,
          branch: "main",
          url: `http://127.0.0.1:${address.port}/fixture.git`,
        }),
      ).rejects.toMatchObject({ cancelled: false, retryable });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports an already-cancelled clone as cancelled", async () => {
    const clone = cloneRepo({ dir: root, url: root, branch: "main", signal: AbortSignal.abort() });
    await expect(clone).rejects.toBeInstanceOf(WorkspaceError);
    await expect(clone).rejects.toMatchObject({ cancelled: true });
  });
});

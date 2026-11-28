import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

  it("reports an already-cancelled clone as cancelled", async () => {
    const clone = cloneRepo({ dir: root, url: root, branch: "main", signal: AbortSignal.abort() });
    await expect(clone).rejects.toBeInstanceOf(WorkspaceError);
    await expect(clone).rejects.toMatchObject({ cancelled: true });
  });
});

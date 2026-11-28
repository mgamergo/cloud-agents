import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const MAX_DIFF_BYTES = 5 * 1024 * 1024;

export class WorkspaceError extends Error {}

async function git(cwd: string, args: string[], extra: { header?: string } = {}): Promise<string> {
  const pre = extra.header ? ["-c", `http.extraHeader=${extra.header}`] : [];
  try {
    const { stdout } = await exec("git", [...pre, ...args], {
      cwd,
      maxBuffer: MAX_DIFF_BYTES * 2,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new WorkspaceError(`git ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
  }
}

/**
 * Clones one branch into `dir` and records the exact commit it starts from. The base branch may move while
 * the agent works; the diff is computed against base_sha and the finalizer branches from base_sha, so the
 * patch always applies. The token travels in a header, never in the remote URL, and the remote is removed
 * after cloning so the agent has nothing to fetch from or push to.
 */
export async function cloneRepo(opts: {
  url: string;
  branch: string;
  dir: string;
  token?: string;
}): Promise<{ baseSha: string }> {
  const header = opts.token ? `Authorization: Bearer ${opts.token}` : undefined;
  await git(
    opts.dir,
    ["clone", "--quiet", "--branch", opts.branch, "--single-branch", "--depth", "50", opts.url, "."],
    {
      ...(header ? { header } : {}),
    },
  );
  await git(opts.dir, ["remote", "remove", "origin"]);
  const baseSha = (await git(opts.dir, ["rev-parse", "HEAD"])).trim();
  return { baseSha };
}

/**
 * Stages everything (respecting .gitignore, so node_modules stays out) and diffs against base_sha. Diffing
 * the index against base_sha also captures any commits the agent made despite being told not to.
 * Returns null for an empty diff, which is a valid outcome: the agent may have decided no change was needed.
 */
export async function computeDiff(
  dir: string,
  baseSha: string,
): Promise<{ patch: string; changedFiles: string[] } | null> {
  await git(dir, ["add", "-A"]);
  const patch = await git(dir, ["diff", "--cached", "--binary", baseSha]);
  if (!patch.trim()) return null;
  if (Buffer.byteLength(patch) > MAX_DIFF_BYTES) {
    throw new WorkspaceError(
      `diff is larger than ${MAX_DIFF_BYTES} bytes; a build artifact probably slipped in`,
    );
  }
  const changedFiles = (await git(dir, ["diff", "--cached", "--name-only", baseSha]))
    .split("\n")
    .filter(Boolean);
  return { patch, changedFiles };
}

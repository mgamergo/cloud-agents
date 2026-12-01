import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const MAX_DIFF_BYTES = 5 * 1024 * 1024;

export class WorkspaceError extends Error {
  readonly cancelled: boolean;
  readonly retryable: boolean;

  constructor(message: string, cancelled = false, retryable = false) {
    super(message);
    this.cancelled = cancelled;
    this.retryable = retryable;
  }
}

async function git(
  cwd: string,
  args: string[],
  extra: { header?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const pre = extra.header ? ["-c", `http.extraHeader=${extra.header}`] : [];
  try {
    const { stdout } = await exec("git", [...pre, ...args], {
      cwd,
      maxBuffer: MAX_DIFF_BYTES * 2,
      signal: extra.signal,
      timeout: 10 * 60_000,
      killSignal: "SIGKILL",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (err) {
    if (extra.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new WorkspaceError(`git ${args[0]} was cancelled`, true);
    }
    const stderr =
      err instanceof Error && "stderr" in err && typeof err.stderr === "string" ? err.stderr : "";
    const message = err instanceof Error ? err.message : String(err);
    const details = (stderr || message).trim();
    const safe = extra.header ? details.replaceAll(extra.header, "[redacted]") : details;
    const retryable =
      args[0] === "clone" &&
      (/returned error: (408|425|429|5[0-9]{2})\b/i.test(stderr) ||
        /could not resolve host|failed to connect|connection reset|connection refused|early EOF|operation timed out|empty reply from server|remote end hung up unexpectedly/i.test(
          stderr,
        ));
    throw new WorkspaceError(`git ${args[0]} failed: ${safe}`, false, retryable);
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
  signal?: AbortSignal;
}): Promise<{ baseSha: string }> {
  const local = { signal: opts.signal };
  const header = opts.token ? `Authorization: Bearer ${opts.token}` : undefined;
  await git(
    opts.dir,
    ["clone", "--quiet", "--branch", opts.branch, "--single-branch", "--depth", "50", opts.url, "."],
    { ...local, header },
  );
  await git(opts.dir, ["remote", "remove", "origin"], local);
  const baseSha = (await git(opts.dir, ["rev-parse", "HEAD"], local)).trim();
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
  signal?: AbortSignal,
): Promise<{ patch: string; changedFiles: string[] } | null> {
  const extra = { signal };
  await git(dir, ["add", "-A"], extra);
  const patch = await git(dir, ["diff", "--cached", "--binary", baseSha], extra);
  if (!patch.trim()) return null;
  if (Buffer.byteLength(patch) > MAX_DIFF_BYTES) {
    throw new WorkspaceError(
      `diff is larger than ${MAX_DIFF_BYTES} bytes; a build artifact probably slipped in`,
    );
  }
  const changedFiles = (await git(dir, ["diff", "--cached", "--name-only", "-z", baseSha], extra))
    .split("\0")
    .filter(Boolean);
  return { patch, changedFiles };
}

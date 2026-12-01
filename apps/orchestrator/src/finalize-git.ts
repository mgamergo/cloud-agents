import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FinalizeError, gitRemoteError } from "./finalize-errors.ts";
import { checkStaged, MAX_PATCH_BYTES } from "./policy.ts";

const exec = promisify(execFile);

export function resultBranch(runId: string): string {
  return `agent/${runId}`;
}

function stderr(err: unknown): string {
  return err instanceof Error && "stderr" in err && typeof err.stderr === "string" ? err.stderr : "";
}

export async function withResultCommit<T>(
  input: {
    base: string;
    baseSha: string;
    patch: string;
    runId: string;
    createdAt: Date;
    remote: string;
    token: string;
  },
  finish: (result: { paths: string[]; push: (canWrite: () => Promise<void>) => Promise<void> }) => Promise<T>,
): Promise<T | null> {
  const { base, baseSha, patch, runId, createdAt, remote, token } = input;
  if (!/^[a-f0-9]{40}$/.test(baseSha)) throw new FinalizeError("finalize_failed", "Invalid base commit");
  const cwd = await mkdtemp(join(tmpdir(), "ca-finalize-"));
  const date = `@${Math.floor(createdAt.getTime() / 1000)} +0000`;
  const cleanEnv = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    LANG: "C",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(cwd, "no-global-config"),
    GIT_AUTHOR_NAME: "cloud-agents[bot]",
    GIT_AUTHOR_EMAIL: "cloud-agents[bot]@users.noreply.github.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "cloud-agents[bot]",
    GIT_COMMITTER_EMAIL: "cloud-agents[bot]@users.noreply.github.com",
    GIT_COMMITTER_DATE: date,
  };
  const git = async (args: string[], env: NodeJS.ProcessEnv = cleanEnv): Promise<string> =>
    (await exec("git", args, { cwd, env, maxBuffer: MAX_PATCH_BYTES * 2, timeout: 45_000 })).stdout;

  const remoteGit = async (args: string[]): Promise<string> => {
    try {
      return await git(["-c", "http.followRedirects=false", "-c", "credential.helper=", ...args], {
        ...cleanEnv,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      });
    } catch (err) {
      throw gitRemoteError(args[0] ?? "request", stderr(err));
    }
  };

  const prepare = async () => {
    const baseRef = `refs/heads/${base}`;
    await git(["check-ref-format", baseRef]);
    await git(["init", "--quiet", "--template="]);
    await git(["remote", "add", "origin", remote]);
    await remoteGit(["fetch", "--quiet", "--no-tags", "origin", baseRef]);
    try {
      await git(["merge-base", "--is-ancestor", baseSha, "FETCH_HEAD"]);
    } catch {
      throw new FinalizeError("finalize_failed", "Base commit is outside the base branch history");
    }
    await git(["read-tree", baseSha]);
    await writeFile(join(cwd, ".git", "result.patch"), patch);
    try {
      await git(["apply", "--cached", "--binary", "--whitespace=nowarn", ".git/result.patch"]);
    } catch {
      throw new FinalizeError("finalize_failed", "Patch does not apply to the recorded base");
    }

    // Git's info/attributes overrides repository diff drivers and restores binary autodetection.
    await mkdir(join(cwd, ".git", "info"), { recursive: true });
    await writeFile(join(cwd, ".git", "info", "attributes"), "* !diff\n");
    const diff = ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv"];
    const raw = await git([...diff, "--raw", "-z", baseSha, "--"]);
    if (!raw) return null;
    const entries = raw.split("\0");
    const paths: string[] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      if (/^:(?:160000 |\d+ 160000 )/.test(entries[i] ?? "")) {
        throw new FinalizeError("policy_gitmodules_change", "Patch changes a submodule");
      }
      paths.push(entries[i + 1] ?? "");
    }
    const numstat = await git([...diff, "--numstat", "-z", baseSha, "--"]);
    const binaryFiles = numstat.split("\0").filter((entry) => entry.startsWith("-\t-\t")).length;
    let textDiff: string;
    try {
      textDiff = await git([...diff, "--text", "--unified=0", baseSha, "--"]);
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new FinalizeError("diff_too_large", "Expanded patch exceeds the scan limit");
      }
      throw err;
    }
    checkStaged(paths, binaryFiles, textDiff);
    const tree = (await git(["write-tree"])).trim();
    const commit = (
      await git(["commit-tree", tree, "-p", baseSha, "-m", `Apply cloud-agents run ${runId}`])
    ).trim();
    const ref = `refs/heads/${resultBranch(runId)}`;
    const current = async () => (await remoteGit(["ls-remote", "--refs", "origin", ref])).split("\t", 1)[0];
    return {
      paths,
      async push(canWrite: () => Promise<void>) {
        const existing = await current();
        if (existing === commit) return;
        if (existing) {
          throw new FinalizeError("github_rejected", "The result branch points to a different commit");
        }
        await canWrite();
        try {
          // An empty expected value makes this a create-only ref update.
          await remoteGit(["push", "--quiet", `--force-with-lease=${ref}:`, "origin", `${commit}:${ref}`]);
        } catch (err) {
          if ((await current()) !== commit) throw err;
        }
      },
    };
  };
  try {
    const result = await prepare().catch((err: unknown) => {
      if (err instanceof FinalizeError) throw err;
      throw new FinalizeError("finalize_failed", "Could not prepare the result commit");
    });
    return result ? await finish(result) : null;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

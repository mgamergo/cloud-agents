import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable, Writable } from "node:stream";

/** Output beyond this is dropped while a command runs. Truncation for the model happens later. */
const MAX_CAPTURE = 4 * 1024 * 1024;

export type BashResult = { output: string; exitCode: number | null; timedOut: boolean; cancelled: boolean };

function killProcessGroup(pid: number): boolean {
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * One persistent bash process per run, because the bash tool's contract is a session: `cd` and exported
 * variables carry over between calls.
 *
 * Each command is written followed by a sentinel line carrying a random nonce and the exit status, and
 * output is read until the sentinel appears. The nonce is per shell so the agent cannot fake completion
 * by printing a sentinel itself. Commands run with stdin from /dev/null, otherwise a command that reads
 * stdin (`cat` with no file) would swallow the sentinel. The shell runs in its own process group, so a
 * timeout or cancel kills npm and every child it spawned, not only bash.
 */
export class BashSession {
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private lastError: Error | undefined;
  private onCommandError: ((err: Error) => void) | undefined;
  private nonce = "";
  private queue: Promise<unknown> = Promise.resolve();

  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(cwd: string, env: NodeJS.ProcessEnv) {
    this.cwd = cwd;
    this.env = env;
  }

  /** Commands run one at a time, in order, like a human typing into one terminal. */
  run(command: string, timeoutMs: number, signal?: AbortSignal): Promise<BashResult> {
    const next = this.queue.then(() => this.exec(command, timeoutMs, signal));
    this.queue = next.catch(() => {});
    return next;
  }

  restart(): void {
    this.kill();
  }

  kill(): void {
    const child = this.child;
    this.child = null;
    if (!child?.pid) return;
    if (!killProcessGroup(child.pid)) child.kill("SIGKILL");
  }

  private start() {
    this.nonce = randomBytes(8).toString("hex");
    const child = spawn("bash", ["--noprofile", "--norc"], {
      cwd: this.cwd,
      env: this.env,
      detached: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child = child;
    this.lastError = undefined;
    const onError = (err: Error) => {
      if (this.child !== child) return;
      this.lastError = err;
      this.kill();
      this.onCommandError?.(err);
    };
    child.on("error", onError);
    child.stdin.on("error", onError);
    child.on("exit", () => {
      if (child.pid) killProcessGroup(child.pid);
      if (this.child === child) this.child = null;
    });
    child.stdout.setEncoding("utf8");
    // Merge stderr into stdout inside the shell, so the two keep their relative order.
    child.stdin.write("exec 2>&1\n");
    return child;
  }

  private exec(command: string, timeoutMs: number, signal?: AbortSignal): Promise<BashResult> {
    if (signal?.aborted) {
      return Promise.resolve({ output: "", exitCode: null, timedOut: false, cancelled: true });
    }
    const child = this.child ?? this.start();
    const sentinel = `__CA_DONE_${this.nonce}__`;
    const pattern = new RegExp(`\\n?${sentinel}(\\d+)\\n`);
    return new Promise<BashResult>((resolve) => {
      let buf = "";
      let tail = "";
      let dropped = 0;
      let settled = false;
      const finish = (result: BashResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
        this.onCommandError = undefined;
        resolve(result);
      };
      const onData = (chunk: string) => {
        const remaining = MAX_CAPTURE - buf.length;
        buf += chunk.slice(0, remaining);
        dropped += Buffer.byteLength(chunk.slice(remaining));
        tail = (tail + chunk).slice(-256);
        const m = pattern.exec(dropped ? tail : buf);
        if (m) {
          const output = dropped ? `${buf}\n[${dropped} bytes of output dropped]` : buf.slice(0, m.index);
          finish({ output, exitCode: Number(m[1]), timedOut: false, cancelled: false });
        }
      };
      const onExit = () => {
        finish({
          output: `${buf}\n[the shell exited; a new one will start on the next command]`,
          exitCode: null,
          timedOut: false,
          cancelled: false,
        });
      };
      const onAbort = () => {
        this.kill();
        finish({ output: `${buf}\n[cancelled]`, exitCode: null, timedOut: false, cancelled: true });
      };
      const onError = (err: Error) => {
        finish({
          output: `${buf}\n[shell error: ${err.message}]`,
          exitCode: null,
          timedOut: false,
          cancelled: false,
        });
      };
      const timer = setTimeout(() => {
        this.kill();
        finish({
          output: `${buf}\n[command timed out after ${Math.round(timeoutMs / 1000)}s and was killed; the shell was restarted, so cd and exported variables are reset]`,
          exitCode: null,
          timedOut: true,
          cancelled: false,
        });
      }, timeoutMs);
      child.stdout.on("data", onData);
      child.on("exit", onExit);
      this.onCommandError = onError;
      signal?.addEventListener("abort", onAbort, { once: true });
      if (this.lastError) {
        onError(this.lastError);
        return;
      }
      child.stdin.write(`{\n${command}\n} </dev/null\nprintf '\\n${sentinel}%s\\n' "$?"\n`);
    });
  }
}

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable, Writable } from "node:stream";

/** Output beyond this is dropped while a command runs. Truncation for the model happens later. */
const MAX_CAPTURE = 4 * 1024 * 1024;

export type BashResult = { output: string; exitCode: number | null; timedOut: boolean };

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
  private nonce = "";
  private queue: Promise<unknown> = Promise.resolve();

  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(cwd: string, env: NodeJS.ProcessEnv) {
    this.cwd = cwd;
    this.env = env;
  }

  /** Commands run one at a time, in order, like a human typing into one terminal. */
  run(command: string, timeoutMs: number): Promise<BashResult> {
    const next = this.queue.then(() => this.exec(command, timeoutMs));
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
    try {
      process.kill(-child.pid, "SIGKILL"); // negative pid: the whole process group
    } catch {
      child.kill("SIGKILL");
    }
  }

  private start() {
    this.nonce = randomBytes(8).toString("hex");
    const child = spawn("bash", ["--noprofile", "--norc"], {
      cwd: this.cwd,
      env: this.env,
      detached: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    // Merge stderr into stdout inside the shell, so the two keep their relative order.
    child.stdin.write("exec 2>&1\n");
    this.child = child;
    return child;
  }

  private exec(command: string, timeoutMs: number): Promise<BashResult> {
    const child = this.child ?? this.start();
    const sentinel = `__CA_DONE_${this.nonce}__`;
    const pattern = new RegExp(`\\n?${sentinel}(\\d+)\\n`);
    return new Promise<BashResult>((resolve) => {
      let buf = "";
      let dropped = 0;
      const finish = (result: BashResult) => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("exit", onExit);
        resolve(result);
      };
      const onData = (chunk: Buffer) => {
        if (buf.length < MAX_CAPTURE) buf += chunk.toString("utf8");
        else dropped += chunk.length;
        const m = pattern.exec(buf);
        if (m) {
          let output = buf.slice(0, m.index);
          if (dropped) output += `\n[${dropped} bytes of output dropped]`;
          finish({ output, exitCode: Number(m[1]), timedOut: false });
        }
      };
      const onExit = () => {
        this.child = null;
        finish({
          output: `${buf}\n[the shell exited; a new one will start on the next command]`,
          exitCode: null,
          timedOut: false,
        });
      };
      const timer = setTimeout(() => {
        this.kill();
        finish({
          output: `${buf}\n[command timed out after ${Math.round(timeoutMs / 1000)}s and was killed; the shell was restarted, so cd and exported variables are reset]`,
          exitCode: null,
          timedOut: true,
        });
      }, timeoutMs);
      child.stdout.on("data", onData);
      child.on("exit", onExit);
      child.stdin.write(`{\n${command}\n} </dev/null\nprintf '\\n${sentinel}%s\\n' "$?"\n`);
    });
  }
}

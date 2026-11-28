import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DoneMsg, FailMsg, RunSpec, SandboxToGateway } from "@ca/contracts";
import type { Link, LinkHandlers } from "./link.ts";

/**
 * Runs the adapter with no gateway: every message is printed as one JSON line and acked immediately, and
 * artifacts are written to `outDir`. Used by `--local` runs and by tests.
 */
export class LocalLink implements Link {
  private handlers: LinkHandlers | null = null;
  private readonly abort = new AbortController();
  readonly cancelled = this.abort.signal;
  readonly finished: (DoneMsg | FailMsg)[] = [];

  private readonly spec: RunSpec;
  private readonly outDir: string;
  private readonly write: (line: string) => void;

  constructor(
    spec: RunSpec,
    outDir: string,
    write: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
  ) {
    this.spec = spec;
    this.outDir = outDir;
    this.write = write;
  }

  async start(handlers: LinkHandlers): Promise<RunSpec> {
    this.handlers = handlers;
    handlers.onResume(0);
    return this.spec;
  }

  send(msg: SandboxToGateway): void {
    this.write(JSON.stringify(msg));
    if (msg.type === "event" && !msg.event.ephemeral) this.handlers?.onAck(msg.event.seq);
  }

  async upload(kind: "diff" | "transcript", body: string): Promise<string> {
    await mkdir(this.outDir, { recursive: true });
    const file = path.join(this.outDir, kind === "diff" ? "diff.patch" : "transcript.jsonl");
    await writeFile(file, body, "utf8");
    return file;
  }

  async finish(msg: DoneMsg | FailMsg): Promise<void> {
    this.finished.push(msg);
    this.write(JSON.stringify(msg));
  }

  cancel(): void {
    this.abort.abort();
  }

  close(): void {}
}

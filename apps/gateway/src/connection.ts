import {
  CloseCode,
  type DoneMsg,
  type FailMsg,
  type GatewayToSandbox,
  type HelloMsg,
  objectKeys,
  type RunEvent,
  type RunStatus,
  SandboxToGateway,
} from "@ca/contracts";
import { failRun, getRun, loadRunWithSpec, type Pool, transition } from "@ca/db";
import { appendEvent, type BlobStore, type Logger, lastStreamSeq, type Redis } from "@ca/server-kit";
import { type RawData, WebSocket } from "ws";
import type { ProgressTracker } from "./progress.ts";

export type ConnectionDeps = {
  pool: Pool;
  redis: Redis;
  blobs: BlobStore;
  log: Logger;
  progress: ProgressTracker;
};

/** Processes sandbox WebSocket messages one at a time in arrival order. */
export class SandboxConnection {
  readonly runId: string;
  private readonly ws: WebSocket;
  private readonly deps: ConnectionDeps;
  private chain: Promise<void> = Promise.resolve();
  /** Set after a failed write, a rejection, or a terminal message: later messages are ignored. */
  private broken = false;
  private draining = false;
  private helloDone = false;
  private maxAcked = 0;

  constructor(ws: WebSocket, runId: string, deps: ConnectionDeps) {
    this.ws = ws;
    this.runId = runId;
    this.deps = deps;
    ws.on("message", (data) => {
      if (this.draining) return;
      this.chain = this.chain
        .then(() => this.onMessage(data))
        .catch((err: unknown) => {
          // A later cumulative ack would let the adapter discard the event that failed.
          this.broken = true;
          deps.log.error({ err, runId }, "message handling failed");
          ws.close(1011, "internal error");
        });
    });
  }

  async close(): Promise<void> {
    this.draining = true;
    await this.chain;
    this.ws.close(1012, "service restarting");
  }

  cancel(): void {
    this.send({ type: "control", action: "cancel" });
  }

  private async onMessage(data: RawData): Promise<void> {
    if (this.broken) return;
    let value: unknown;
    try {
      value = JSON.parse(data.toString());
    } catch {
      return this.reject("bad message", CloseCode.BadMessage);
    }
    const parsed = SandboxToGateway.safeParse(value);
    if (!parsed.success) return this.reject("bad message", CloseCode.BadMessage);
    const msg = parsed.data;
    if (!this.helloDone && msg.type !== "hello") return this.reject("hello first", CloseCode.BadMessage);

    switch (msg.type) {
      case "hello":
        return this.hello(msg);
      case "event":
        return this.event(msg.event);
      case "heartbeat":
        return;
      case "done":
        return this.done(msg);
      case "fail":
        return this.fail(msg);
    }
  }

  private async hello(msg: HelloMsg): Promise<void> {
    const { runId, deps } = this;
    if (msg.runId !== runId) return this.reject("token is for another run", CloseCode.Rejected);
    await transition(deps.pool, { runId, to: "RUNNING", from: ["PROVISIONING"] });
    const loaded = await loadRunWithSpec(deps.pool, runId);
    if (!loaded || (loaded.run.status !== "RUNNING" && loaded.run.status !== "FINALIZING")) {
      return this.reject(`run is ${loaded?.run.status ?? "missing"}`, CloseCode.Rejected, loaded?.run.status);
    }
    const ackedUpTo = Math.max(await lastStreamSeq(deps.redis, runId), loaded.run.lastEventSeq);
    this.maxAcked = ackedUpTo;
    this.helloDone = true;
    this.send({ type: "welcome", spec: loaded.spec, ackedUpTo });
    deps.log.info({ runId, ackedUpTo }, "sandbox welcomed");
  }

  private async event(event: RunEvent): Promise<void> {
    const { runId, deps } = this;
    if (event.runId !== runId) return this.reject("event for another run", CloseCode.BadMessage);
    await appendEvent(deps.redis, event);
    this.maxAcked = Math.max(this.maxAcked, event.seq);
    deps.progress.mark(runId, event.seq);
    this.send({ type: "ack", upTo: this.maxAcked });
  }

  private async done(msg: DoneMsg): Promise<void> {
    const { runId, deps } = this;
    if (
      msg.transcriptKey !== objectKeys.transcript(runId) ||
      (msg.diffKey !== null && msg.diffKey !== objectKeys.diff(runId))
    ) {
      return this.reject("artifact keys do not belong to this run", CloseCode.BadMessage);
    }
    // Stop handling anything queued behind a terminal message.
    this.broken = true;
    const current = await getRun(deps.pool, runId);
    if (current?.status === "RUNNING") {
      const [transcriptExists, diffExists] = await Promise.all([
        deps.blobs.exists(msg.transcriptKey),
        msg.diffKey === null || deps.blobs.exists(msg.diffKey),
      ]);
      // A retryable close leaves the adapter's pending completion intact for reconnect.
      if (!transcriptExists || !diffExists)
        throw new Error("completion arrived before artifacts were stored");
    }
    // Flush only what Redis has confirmed. msg.lastSeq is the adapter's claim, not proof of storage:
    // recording it would let a later welcome advertise events as acked that were never stored.
    await deps.progress.flush(runId);
    const moved = await transition(deps.pool, {
      runId,
      to: "FINALIZING",
      from: ["RUNNING"],
      set: {
        baseSha: msg.baseSha,
        summary: msg.summary,
        changedFiles: msg.changedFiles,
        diffObjectKey: msg.diffKey,
        transcriptObjectKey: msg.transcriptKey,
      },
    });
    if (!moved) {
      const current = await getRun(deps.pool, runId);
      if (current?.status !== "FINALIZING" && current?.status !== "SUCCEEDED") {
        return this.reject("run moved on", CloseCode.Rejected, current?.status);
      }
    }
    this.send({ type: "done.ack" });
    this.ws.close(1000, "done");
  }

  private async fail(msg: FailMsg): Promise<void> {
    const { runId, deps } = this;
    // Stop handling anything queued behind a terminal message.
    this.broken = true;
    // Flush only what Redis has confirmed. msg.lastSeq is the adapter's claim, not proof of storage:
    // recording it would let a later welcome advertise events as acked that were never stored.
    await deps.progress.flush(runId);
    const { run, retryRunId } = await failRun(deps.pool, {
      runId,
      code: msg.code,
      message: msg.message,
      to: msg.code === "deadline_exceeded" ? "TIMED_OUT" : "FAILED",
      from: ["PROVISIONING", "RUNNING"],
    });
    deps.log.info({ runId, status: run?.status, retryRunId }, "sandbox reported failure");
    this.send({ type: "done.ack" });
    this.ws.close(1000, "failed");
  }

  private reject(reason: string, code: number, status?: RunStatus): void {
    this.broken = true;
    this.send({ type: "reject", reason, status });
    this.ws.close(code, reason);
  }

  private send(msg: GatewayToSandbox): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

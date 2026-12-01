import { setTimeout as delay } from "node:timers/promises";
import {
  type ArtifactKind,
  CloseCode,
  type DoneMsg,
  type FailMsg,
  GatewayToSandbox,
  type RunSpec,
  type RunStatus,
  type SandboxToGateway,
} from "@ca/contracts";
import { type RawData, WebSocket } from "ws";
import { z } from "zod";
import type { Link, LinkHandlers } from "./link.ts";

/** Connection settings for the sandbox gateway. */
export type GatewayLinkOptions = {
  /** ws:// or wss:// base, e.g. ws://gateway:8080. The socket path is /v1/sandbox. */
  url: string;
  runId: string;
  token: string;
  adapterVersion: string;
  log?: (msg: string) => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  heartbeatMs?: number;
  welcomeTimeoutMs?: number;
  finishTimeoutMs?: number;
  uploadAttempts?: number;
};

/** Full-jitter exponential backoff: a random delay in [0, min(max, initial * 2^attempt)]. */
export function backoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  return random() * Math.min(maxMs, initialMs * 2 ** attempt);
}

const ArtifactResponse = z.object({ key: z.string() });

/** The adapter's outbound WebSocket to the run gateway. Reconnects and resends after every reconnect. */
export class GatewayLink implements Link {
  private readonly options: GatewayLinkOptions;
  private readonly abort = new AbortController();
  readonly cancelled = this.abort.signal;

  private socket?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private welcomeTimer?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private handlers?: LinkHandlers;
  private starting?: { resolve: (spec: RunSpec) => void; reject: (err: Error) => void };
  private pendingFinish?: { msg: DoneMsg | FailMsg; settle: (err?: Error) => void };
  private lastRejectStatus?: RunStatus;
  private attempt = 0;
  private ready = false;
  private closedByUs = false;
  private finished = false;

  constructor(options: GatewayLinkOptions) {
    this.options = options;
  }

  /** Connects and returns the spec from the first welcome. */
  start(handlers: LinkHandlers): Promise<RunSpec> {
    this.handlers = handlers;
    return new Promise((resolve, reject) => {
      this.starting = { resolve, reject };
      this.connect();
    });
  }

  /** Sends on a welcomed socket. The emitter buffers events for replay. */
  send(msg: SandboxToGateway): void {
    const socket = this.socket;
    if (this.ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  }

  /** Uploads an artifact, retrying network and server failures. */
  async upload(kind: ArtifactKind, body: string): Promise<string> {
    const { url, runId, token, uploadAttempts = 5 } = this.options;
    // Authorization carries the run token. Use ws:// and http:// only on the platform's private
    // sandbox network (Docker's internal network locally). Elsewhere use wss:// and https://.
    const httpBase = url.replace(/^ws(s?):\/\//, "http$1://");
    const endpoint = `${httpBase}/v1/runs/${runId}/artifacts/${kind}`;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await delay(this.backoff(attempt - 1));
      const lastAttempt = attempt + 1 >= uploadAttempts;
      let response: Response;
      let text: string;
      try {
        response = await fetch(endpoint, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
          body,
          signal: AbortSignal.any([this.cancelled, AbortSignal.timeout(30_000)]),
        });
        // The timeout also covers the body. A stalled body is retried only where the status itself would be.
        text = await response.text().catch((error: unknown) => {
          if (response.status === 200 || (response.status >= 500 && response.status <= 599)) throw error;
          return "";
        });
      } catch (error) {
        if (lastAttempt || this.cancelled.aborted) throw error;
        continue;
      }
      if (response.status === 200) return ArtifactResponse.parse(JSON.parse(text)).key;
      const message = text;
      if (lastAttempt || response.status < 500 || response.status > 599) {
        throw new Error(`artifact upload failed (${response.status}): ${message}`);
      }
    }
  }

  /**
   * Resends the terminal message until no further delivery is needed: the gateway acked it, or a
   * reconnect is rejected because the run is already in a status the message would have produced. In the
   * second case the message may not have been the cause (the platform can fail or time out a run on its
   * own), but delivering it again would be a no-op compare-and-set, so the promise resolves either way.
   * A rejection for any other status settles it with an error.
   */
  finish(msg: DoneMsg | FailMsg): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (err?: Error) => {
        clearTimeout(timer);
        this.pendingFinish = undefined;
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(
        () => settle(new Error("timed out waiting for the gateway to acknowledge finish")),
        this.options.finishTimeoutMs ?? 120_000,
      );
      this.pendingFinish = { msg, settle };
      this.send(msg);
    });
  }

  /** Stops the socket and its reconnect loop. */
  close(): void {
    if (this.closedByUs) return;
    this.closedByUs = true;
    this.ready = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.welcomeTimer);
    clearTimeout(this.reconnect);
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
      socket.close(1000);
    }
  }

  shutdown(reason: string): void {
    if (!this.cancelled.aborted) this.abort.abort(reason);
    this.close();
  }

  private backoff(attempt: number): number {
    return backoffDelay(attempt, this.options.initialBackoffMs ?? 500, this.options.maxBackoffMs ?? 15_000);
  }

  private connect(): void {
    const {
      url,
      runId,
      token,
      adapterVersion,
      heartbeatMs = 10_000,
      welcomeTimeoutMs = 30_000,
      log,
    } = this.options;
    const socket = new WebSocket(`${url}/v1/sandbox`, {
      headers: { authorization: `Bearer ${token}` },
      handshakeTimeout: welcomeTimeoutMs,
    });
    this.socket = socket;
    this.lastRejectStatus = undefined;
    socket.on("open", () => {
      this.welcomeTimer = setTimeout(() => socket.terminate(), welcomeTimeoutMs);
      socket.send(JSON.stringify({ type: "hello", runId, adapterVersion } satisfies SandboxToGateway));
      this.heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "heartbeat" }));
      }, heartbeatMs);
    });
    socket.on("message", (data) => {
      if (socket === this.socket && !this.closedByUs) this.onMessage(data);
    });
    socket.on("error", (err) => log?.(`gateway socket error: ${err.message}`));
    socket.on("close", (code, reason) => {
      if (socket === this.socket) this.onClose(code, reason.toString());
    });
  }

  private onMessage(data: RawData): void {
    let value: unknown;
    try {
      value = JSON.parse(data.toString());
    } catch {
      this.options.log?.("gateway sent invalid JSON");
      return;
    }
    const parsed = GatewayToSandbox.safeParse(value);
    if (!parsed.success) {
      this.options.log?.("gateway sent an invalid message");
      return;
    }
    const msg = parsed.data;
    switch (msg.type) {
      case "welcome":
        clearTimeout(this.welcomeTimer);
        this.ready = true;
        this.attempt = 0;
        // Replay must run synchronously before delivering a pending finish or releasing start.
        this.handlers?.onResume(msg.ackedUpTo);
        if (this.pendingFinish) this.send(this.pendingFinish.msg);
        this.starting?.resolve(msg.spec);
        this.starting = undefined;
        break;
      case "ack":
        this.handlers?.onAck(msg.upTo);
        break;
      case "control":
        this.abort.abort("cancelled by the platform");
        break;
      case "done.ack":
        this.finished = true;
        this.pendingFinish?.settle();
        break;
      case "reject":
        this.lastRejectStatus = msg.status;
        this.options.log?.(`gateway rejected the run: ${msg.reason}`);
        break;
    }
  }

  private onClose(code: number, reason: string): void {
    this.ready = false;
    this.socket = undefined;
    clearInterval(this.heartbeat);
    clearTimeout(this.welcomeTimer);
    if (this.closedByUs || this.finished) return;
    if (code === CloseCode.Rejected || code === CloseCode.BadMessage) {
      const message = `rejected by the gateway: ${reason}`;
      const { pendingFinish, lastRejectStatus: status } = this;
      if (pendingFinish) {
        const type = pendingFinish.msg.type;
        const applied =
          type === "done"
            ? status === "FINALIZING" || status === "SUCCEEDED"
            : status === "FAILED" || status === "TIMED_OUT";
        if (applied) {
          pendingFinish.settle();
        } else {
          const reason = `the gateway rejected the run (status ${status ?? "unknown"}) before acknowledging ${type}`;
          pendingFinish.settle(new Error(reason));
          this.abort.abort(reason);
        }
        this.options.log?.(message);
      } else {
        this.abort.abort(message);
        this.starting?.reject(new Error(message));
        this.starting = undefined;
      }
      return;
    }
    this.reconnect = setTimeout(() => this.connect(), this.backoff(this.attempt++));
  }
}

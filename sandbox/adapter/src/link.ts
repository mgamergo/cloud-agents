import type { ArtifactKind, DoneMsg, FailMsg, RunSpec, SandboxToGateway } from "@ca/contracts";

export type LinkHandlers = {
  /** The gateway stored every event with seq <= upTo. */
  onAck: (upTo: number) => void;
  /** (Re)connected; the gateway already has everything up to ackedUpTo. */
  onResume: (ackedUpTo: number) => void;
};

/**
 * The adapter's connection to the outside world. In production this is the outbound WebSocket to the
 * gateway (`GatewayLink`); for local runs it prints events to stdout (`LocalLink`). The run driver does
 * not know which one it has.
 */
export interface Link {
  /** Connects and returns the run spec (from the first welcome). */
  start(handlers: LinkHandlers): Promise<RunSpec>;
  /** Best effort. Messages sent while disconnected are dropped; events are resent after reconnecting. */
  send(msg: SandboxToGateway): void;
  /** Aborted when the gateway sends a cancel, or rejects this run. */
  readonly cancelled: AbortSignal;
  /** Stores a blob and returns its object key. Retried by the link; idempotent by key. */
  upload(kind: ArtifactKind, body: string): Promise<string>;
  /** Delivers done/fail reliably: resent after reconnects until the gateway confirms it. */
  finish(msg: DoneMsg | FailMsg): Promise<void>;
  close(): void;
}

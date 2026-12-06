import { z } from "zod";
import { RunEvent } from "./events.ts";
import { ErrorCode, RunStatus } from "./status.ts";

/** What the sandbox needs to do its job. Sent by the gateway in `welcome`, read from Postgres. */
export const RunSpec = z.object({
  runId: z.uuid(),
  taskId: z.uuid(),
  attempt: z.number().int().positive(),
  repo: z.string(),
  baseBranch: z.string(),
  prompt: z.string(),
  /** Catalog model id selected for this run. Null/absent means the sandbox environment default. */
  model: z.string().min(1).nullable().optional(),
  maxTurns: z.number().int().positive(),
  deadlineAt: z.iso.datetime(),
});
export type RunSpec = z.infer<typeof RunSpec>;

// ---- sandbox -> gateway ----

export const HelloMsg = z.object({
  type: z.literal("hello"),
  runId: z.uuid(),
  adapterVersion: z.string(),
});
export const EventMsg = z.object({ type: z.literal("event"), event: RunEvent });
export const HeartbeatMsg = z.object({ type: z.literal("heartbeat") });
export const DoneMsg = z.object({
  type: z.literal("done"),
  summary: z.string(),
  changedFiles: z.array(z.string()),
  baseSha: z.string(),
  /** null when the agent made no changes. An empty diff is a valid outcome. */
  diffKey: z.string().nullable(),
  transcriptKey: z.string(),
  lastSeq: z.number().int().nonnegative(),
});
/** The adapter hit a terminal error it understands (refusal, turn limit, clone failure). */
export const FailMsg = z.object({
  type: z.literal("fail"),
  code: ErrorCode,
  message: z.string(),
  lastSeq: z.number().int().nonnegative(),
});

export type HelloMsg = z.infer<typeof HelloMsg>;
export type DoneMsg = z.infer<typeof DoneMsg>;
export type FailMsg = z.infer<typeof FailMsg>;

export const SandboxToGateway = z.discriminatedUnion("type", [
  HelloMsg,
  EventMsg,
  HeartbeatMsg,
  DoneMsg,
  FailMsg,
]);
export type SandboxToGateway = z.infer<typeof SandboxToGateway>;

// ---- gateway -> sandbox ----

export const WelcomeMsg = z.object({
  type: z.literal("welcome"),
  spec: RunSpec,
  /** The highest seq already stored for this run. The adapter resends anything newer. */
  ackedUpTo: z.number().int().nonnegative(),
});
export const AckMsg = z.object({ type: z.literal("ack"), upTo: z.number().int().nonnegative() });
export const ControlMsg = z.object({ type: z.literal("control"), action: z.literal("cancel") });
export const DoneAckMsg = z.object({ type: z.literal("done.ack") });
export const RejectMsg = z.object({
  type: z.literal("reject"),
  reason: z.string(),
  status: RunStatus.optional(),
});

export type WelcomeMsg = z.infer<typeof WelcomeMsg>;

export const GatewayToSandbox = z.discriminatedUnion("type", [
  WelcomeMsg,
  AckMsg,
  ControlMsg,
  DoneAckMsg,
  RejectMsg,
]);
export type GatewayToSandbox = z.infer<typeof GatewayToSandbox>;

/** Close codes the gateway uses so the adapter knows whether reconnecting is worthwhile. */
export const CloseCode = {
  /** The run is terminal or the token is invalid. Do not reconnect. */
  Rejected: 4401,
  /** Protocol violation. Do not reconnect. */
  BadMessage: 4400,
} as const;

export const ARTIFACT_KINDS = ["diff", "transcript"] as const;
export const ArtifactKind = z.enum(ARTIFACT_KINDS);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

/** Object-storage key layout. Deterministic, so an upload retry overwrites instead of duplicating. */
export const objectKeys = {
  diff: (runId: string) => `runs/${runId}/diff.patch`,
  transcript: (runId: string) => `runs/${runId}/transcript.jsonl`,
} as const;

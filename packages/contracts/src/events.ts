import { z } from "zod";

/**
 * The event envelope. Every event belongs to one run and carries a per-run `seq` assigned by its only
 * writer, the adapter inside the sandbox. `(runId, seq)` is the idempotency key everywhere downstream:
 * the Postgres primary key, the SSE `id:` line, and the UI reducer's dedupe check.
 */
const Base = z.object({
  runId: z.uuid(),
  seq: z.number().int().positive(),
  /** Adapter clock, ISO-8601. For display only; ordering always uses seq. */
  ts: z.iso.datetime(),
});

export const MessageDeltaPayload = z.object({ messageId: z.string(), delta: z.string() });
export const MessagePayload = z.object({ messageId: z.string(), text: z.string() });
export const ToolCallPayload = z.object({ toolUseId: z.string(), name: z.string(), input: z.unknown() });
export const ToolResultPayload = z.object({
  toolUseId: z.string(),
  /** What the UI shows. The model may have received a differently truncated version. */
  output: z.string(),
  isError: z.boolean(),
  truncated: z.boolean(),
  /** Bash exit status when the tool provides one; absent for non-shell tools and older events. */
  exitCode: z.number().int().nullable().optional(),
});
export const LogPayload = z.object({ level: z.enum(["info", "warn", "error"]), message: z.string() });
export const UsagePayload = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});
export const ErrorPayload = z.object({ code: z.string(), message: z.string(), retryable: z.boolean() });
export const DonePayload = z.object({ summary: z.string(), changedFiles: z.array(z.string()) });

export const RunEvent = z.discriminatedUnion("type", [
  // Streaming text chunks are live-only: never persisted, never resent. The final `message` replaces them.
  Base.extend({ type: z.literal("message.delta"), ephemeral: z.literal(true), payload: MessageDeltaPayload }),
  Base.extend({ type: z.literal("message"), ephemeral: z.literal(false), payload: MessagePayload }),
  Base.extend({ type: z.literal("tool.call"), ephemeral: z.literal(false), payload: ToolCallPayload }),
  Base.extend({ type: z.literal("tool.result"), ephemeral: z.literal(false), payload: ToolResultPayload }),
  Base.extend({ type: z.literal("log"), ephemeral: z.literal(false), payload: LogPayload }),
  Base.extend({ type: z.literal("usage"), ephemeral: z.literal(false), payload: UsagePayload }),
  Base.extend({ type: z.literal("error"), ephemeral: z.literal(false), payload: ErrorPayload }),
  Base.extend({ type: z.literal("done"), ephemeral: z.literal(false), payload: DonePayload }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent["type"];

/** An event as the emitter receives it, before it is stamped with runId, seq and ts. */
export type RunEventDraft = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "runId" | "seq" | "ts">
    : never
  : never;

export type PayloadOf<T extends RunEventType> = Extract<RunEvent, { type: T }>["payload"];

import type { RunEvent, RunStatus } from "@ca/contracts";
import { TRANSITIONS } from "@ca/contracts";

export type ToolResult = {
  /** When the result arrived, in epoch milliseconds. */
  at: number;
  output: string;
  isError: boolean;
  truncated: boolean;
  exitCode?: number | null;
};

/** One transcript entry. `at` is the event time in epoch milliseconds; order always follows the stream. */
export type Item = { at: number } & (
  | { kind: "message"; messageId: string; text: string }
  | { kind: "tool"; toolUseId: string; name: string; input: unknown; result?: ToolResult }
  | { kind: "log"; seq: number; level: "info" | "warn" | "error"; message: string }
  | { kind: "error"; seq: number; code: string; message: string }
  | { kind: "done"; summary: string; changedFiles: string[] }
);

export type ToolItem = Extract<Item, { kind: "tool" }>;

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type StreamState = {
  lastSeq: number;
  items: Item[];
  drafts: Record<string, string>;
  status: RunStatus | null;
  usage: Usage;
  ended: boolean;
};

export type Action =
  | { kind: "events"; events: RunEvent[] }
  | { kind: "status"; status: RunStatus }
  | { kind: "end" }
  | { kind: "reset" };

export const initialState: StreamState = {
  lastSeq: 0,
  items: [],
  drafts: {},
  status: null,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ended: false,
};

function reachesStatus(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].some((next) => next === to || reachesStatus(next, to));
}

export function resolveStatus(stream: RunStatus | null, snapshot: RunStatus | undefined) {
  if (!stream) return snapshot;
  if (snapshot && reachesStatus(stream, snapshot)) return snapshot;
  return stream;
}

export function reducer(state: StreamState, action: Action): StreamState {
  switch (action.kind) {
    case "reset":
      return initialState;
    case "status":
      return { ...state, status: action.status };
    case "end":
      return { ...state, ended: true };
    case "events":
      break;
  }

  const { items, drafts, usage } = state;
  let updatedItems: Item[] | undefined;
  let updatedDrafts: Record<string, string> | undefined;
  let updatedUsage: Usage | undefined;
  let lastSeq = state.lastSeq;

  for (const event of action.events) {
    if (event.seq <= lastSeq) continue;
    lastSeq = event.seq;
    const at = Date.parse(event.ts);

    switch (event.type) {
      case "message.delta": {
        const { messageId, delta } = event.payload;
        updatedDrafts ??= { ...drafts };
        const previous = Object.hasOwn(updatedDrafts, messageId) ? updatedDrafts[messageId] : undefined;
        Object.defineProperty(updatedDrafts, messageId, {
          value: (previous ?? "") + delta,
          configurable: true,
          enumerable: true,
          writable: true,
        });
        break;
      }
      case "message":
        if (Object.hasOwn(updatedDrafts ?? drafts, event.payload.messageId)) {
          updatedDrafts ??= { ...drafts };
          delete updatedDrafts[event.payload.messageId];
        }
        updatedItems ??= [...items];
        updatedItems.push({ kind: "message", at, ...event.payload });
        break;
      case "tool.call":
        updatedItems ??= [...items];
        updatedItems.push({ kind: "tool", at, ...event.payload });
        break;
      case "tool.result": {
        const { toolUseId, ...payload } = event.payload;
        const result = { at, ...payload };
        const index = (updatedItems ?? items).findLastIndex(
          (item) => item.kind === "tool" && item.toolUseId === toolUseId,
        );
        const tool = (updatedItems ?? items)[index];
        updatedItems ??= [...items];
        if (tool?.kind === "tool") {
          updatedItems[index] = { ...tool, result };
        } else {
          updatedItems.push({ kind: "tool", at, toolUseId, name: "unknown tool", input: null, result });
        }
        break;
      }
      case "log":
        updatedItems ??= [...items];
        updatedItems.push({ kind: "log", at, seq: event.seq, ...event.payload });
        break;
      case "error": {
        const { code, message } = event.payload;
        updatedItems ??= [...items];
        updatedItems.push({ kind: "error", at, seq: event.seq, code, message });
        break;
      }
      case "done":
        updatedItems ??= [...items];
        updatedItems.push({ kind: "done", at, ...event.payload });
        break;
      case "usage":
        updatedUsage ??= { ...usage };
        updatedUsage.inputTokens += event.payload.inputTokens;
        updatedUsage.outputTokens += event.payload.outputTokens;
        updatedUsage.cacheReadTokens += event.payload.cacheReadTokens;
        updatedUsage.cacheWriteTokens += event.payload.cacheWriteTokens;
        break;
    }
  }

  if (lastSeq === state.lastSeq) return state;
  return {
    ...state,
    lastSeq,
    items: updatedItems ?? items,
    drafts: updatedDrafts ?? drafts,
    usage: updatedUsage ?? usage,
  };
}

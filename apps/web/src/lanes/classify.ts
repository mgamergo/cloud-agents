import type { RunEvent } from "@ca/contracts";
import { z } from "zod";

export type ActivityKind = "read" | "edit" | "shell" | "tests-pass" | "tests-fail";
export type ToolActivity = { kind: ActivityKind; at: number; label: string; seq: number };

const bashInput = z.object({ command: z.string() });
const editorInput = z.object({ command: z.string(), path: z.string() });
const testCommand =
  /^\s*(?:(?:cd\s+\S+\s*&&\s*)*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?(?:vitest|jest)\b|pytest\b|go\s+test\b|cargo\s+test\b))/i;

function exitCode(output: string, isError: boolean, explicit?: number | null): number | null {
  if (explicit !== undefined) return explicit;
  const match = /\[exit code: (\d+|none)\]/.exec(output);
  if (match) return match[1] === "none" ? null : Number(match[1]);
  return isError ? 1 : 0;
}

/**
 * Converts one run's persisted event stream into lane ticks. Events without a matching result stay
 * shell/read/edit-neutral work; shell commands that look like tests become pass/fail only when their
 * exit status is known.
 */
export function classifyToolActivity(events: RunEvent[]): ToolActivity[] {
  const calls = new Map<string, Extract<RunEvent, { type: "tool.call" }>>();
  const activity: ToolActivity[] = [];
  for (const event of events) {
    if (event.type === "tool.call") {
      calls.set(event.payload.toolUseId, event);
      continue;
    }
    if (event.type !== "tool.result") continue;
    const call = calls.get(event.payload.toolUseId);
    if (!call) continue;
    const at = Date.parse(event.ts);
    if (!Number.isFinite(at)) continue;
    if (call.payload.name === "bash") {
      const input = bashInput.safeParse(call.payload.input);
      const command = input.success ? input.data.command : "command";
      let kind: ActivityKind = "shell";
      const metadataOnly = /(?:^|\s)--(?:version|help)\b/.test(command);
      if (input.success && !metadataOnly && testCommand.test(command)) {
        const code = exitCode(event.payload.output, event.payload.isError, event.payload.exitCode);
        kind = code === 0 ? "tests-pass" : "tests-fail";
      }
      activity.push({ kind, at, label: command, seq: event.seq });
    } else if (call.payload.name === "str_replace_based_edit_tool") {
      const input = editorInput.safeParse(call.payload.input);
      const edit = input.success && input.data.command !== "view";
      activity.push({
        kind: edit ? "edit" : "read",
        at,
        label: input.success ? input.data.path : call.payload.name,
        seq: event.seq,
      });
    }
  }
  return activity.sort((a, b) => a.at - b.at || a.seq - b.seq);
}

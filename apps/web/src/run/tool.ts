import { z } from "zod";
import type { ToolItem } from "../stream/reducer";

export type ToolKind = "read" | "edit" | "command" | "test";
export type ToolState = "running" | "ok" | "failed" | "stopped";
export type ToolSummary = {
  kind: ToolKind;
  state: ToolState;
  /** What the tool did, as a verb for file tools; empty for shell commands. */
  verb: string;
  /** The path or command it acted on. */
  target: string;
  durationMs: number | null;
};

const bashInput = z.object({ command: z.string() });
const editorInput = z.object({
  command: z.enum(["view", "create", "str_replace", "insert"]),
  path: z.string(),
});
const editorVerbs = { view: "Read", create: "Create", str_replace: "Edit", insert: "Edit" };

const testCommand =
  /^\s*(?:(?:cd\s+\S+\s*&&\s*)*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?(?:vitest|jest)\b|pytest\b|go\s+test\b|cargo\s+test\b))/i;
const metadataOnly = /(?:^|\s)--(?:version|help)\b/;

function exitCode({ exitCode: explicit, output, isError }: NonNullable<ToolItem["result"]>): number | null {
  if (explicit !== undefined) return explicit;
  // Events recorded before exit codes were structured carry them only in the output.
  const match = /\[exit code: (\d+|none)\]/.exec(output);
  if (match) return match[1] === "none" ? null : Number(match[1]);
  return isError ? 1 : 0;
}

// Summaries printed by node:test, vitest, jest, pytest, cargo and go.
const failureSummary =
  /^(?:ℹ|#)?\s*fail [1-9]\d*\s*$|^✖ failing tests:|\b[1-9]\d* failed\b|^test result: FAILED|^(?:--- )?FAIL\b/m;
// Only node:test ends with a count for every outcome. A summary such as pytest's "1 passed, 1 error" can fail
// without naming a failure.
const completePass = ["pass [1-9]\\d*", "fail 0", "cancelled 0"].map(
  (count) => new RegExp(`^(?:ℹ|#) ${count}\\s*$`, "m"),
);

/**
 * Whether a test command passed, or null when it can't be told. The exit code belongs to the last command, so in
 * `npm test; echo done` or `npm test | tail` it says nothing about the tests. `tail` does keep the end of the
 * output, so a complete summary there is enough.
 */
function testsPassed(command: string, result: NonNullable<ToolItem["result"]>): boolean | null {
  if (exitCode(result) !== 0 || failureSummary.test(result.output)) return false;
  const chain = command.trim().replace(/\d?>&\d|&&/g, " ");
  if (/[;&\n]|\|\|/.test(chain)) return null;
  const filters = chain.split("|").slice(1);
  if (filters.length === 0) return true;
  return filters.every((filter) => /^\s*(?:tail|tee|cat)\b/.test(filter)) &&
    completePass.every((count) => count.test(result.output))
    ? true
    : null;
}

/** Describes one tool call for the transcript and the timeline. */
export function summarizeTool(item: ToolItem, runEnded: boolean): ToolSummary {
  const { result } = item;
  const durationMs = result ? Math.max(0, result.at - item.at) : null;
  const state = (failed: boolean): ToolState =>
    !result ? (runEnded ? "stopped" : "running") : failed ? "failed" : "ok";

  if (item.name === "bash") {
    const input = bashInput.safeParse(item.input);
    if (input.success) {
      const { command } = input.data;
      const isTest = testCommand.test(command) && !metadataOnly.test(command);
      const passed = isTest && result ? testsPassed(command, result) : null;
      return {
        kind: isTest && (!result || passed !== null) ? "test" : "command",
        state: state(passed === null ? result !== undefined && exitCode(result) !== 0 : !passed),
        verb: "",
        target: command,
        durationMs,
      };
    }
  }
  if (item.name === "str_replace_based_edit_tool") {
    const input = editorInput.safeParse(item.input);
    if (input.success) {
      const { command, path } = input.data;
      return {
        kind: command === "view" ? "read" : "edit",
        state: state(result?.isError ?? false),
        verb: editorVerbs[command],
        target: path,
        durationMs,
      };
    }
  }
  return { kind: "command", state: state(result?.isError ?? false), verb: "", target: item.name, durationMs };
}

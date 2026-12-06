import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { BashSession } from "./bash.ts";
import { EditorInput, runEditor } from "./editor.ts";
import { ToolError } from "./paths.ts";
import { headTail, MODEL_LIMIT, PREVIEW_LIMIT } from "./truncate.ts";

/**
 * Anthropic-defined client tools. The model is trained on them and they take no schema from us; we only
 * implement the handlers. Keep this array byte-identical for the whole run: it is the first part of the
 * cached prompt prefix.
 */
export const TOOL_DEFINITIONS = [
  { type: "bash_20250124", name: "bash" },
  { type: "text_editor_20250728", name: "str_replace_based_edit_tool", max_characters: MODEL_LIMIT },
] as const;

/**
 * The same tools described as ordinary custom tools, for models that do not know Anthropic's tool types.
 * Names and input shapes match the Anthropic tools, so the handlers below serve both. The schemas are flat
 * objects because several gateways reject a top-level `oneOf`; the handlers validate each command's fields.
 */
export const CUSTOM_TOOL_DEFINITIONS = [
  {
    name: "bash",
    description:
      "Run a command in a persistent bash shell at the repository root. State such as the working directory " +
      "and exported variables persists between calls. Set restart to true to start a fresh shell.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The bash command to run." },
        restart: { type: "boolean", description: "Restart the shell instead of running a command." },
      },
    },
  },
  {
    name: "str_replace_based_edit_tool",
    description:
      "View, create and edit files. view shows a file with line numbers or lists a directory. create writes " +
      "file_text to a new file. str_replace replaces old_str, which must match exactly once, with new_str. " +
      "insert adds insert_text after line insert_line (0 inserts at the top).",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", enum: ["view", "create", "str_replace", "insert"] },
        path: { type: "string", description: "Path relative to the repository root." },
        view_range: {
          type: "array",
          items: { type: "integer" },
          description: "Optional [start, end] line range for view; end -1 means end of file.",
        },
        file_text: { type: "string", description: "Content for create." },
        old_str: { type: "string", description: "Exact text to replace for str_replace." },
        new_str: { type: "string", description: "Replacement text for str_replace." },
        insert_line: { type: "integer", description: "Line after which to insert, for insert." },
        insert_text: { type: "string", description: "Text to insert, for insert." },
      },
      required: ["command", "path"],
    },
  },
] as const;

const BashInput = z.union([z.object({ restart: z.literal(true) }), z.object({ command: z.string().min(1) })]);

export type ToolContext = {
  root: string;
  bash: BashSession;
  /** Where full copies of truncated outputs go, so the model can grep them later. */
  outputDir: string;
  commandTimeoutMs: number;
  signal?: AbortSignal;
};

export type ToolCall = { id: string; name: string; input: unknown };

export type ToolOutcome = {
  /** What goes back to the model in the tool_result block. */
  forModel: string;
  /** What the transcript shows. */
  preview: string;
  isError: boolean;
  truncated: boolean;
  exitCode?: number | null;
};

/**
 * Runs one tool call. Never throws: a failure becomes a result with `isError: true` and a message the
 * model can act on. A dropped tool_result would leave the model waiting for an answer that never comes.
 */
export async function runTool(ctx: ToolContext, call: ToolCall): Promise<ToolOutcome> {
  let raw: string;
  let isError = false;
  let exitCode: number | null | undefined;
  try {
    const result = await dispatch(ctx, call);
    raw = result.output;
    exitCode = result.exitCode;
  } catch (err) {
    isError = true;
    raw = err instanceof ToolError ? err.message : `tool failed: ${(err as Error).message}`;
  }
  let pointer: string | undefined;
  let spillError = "";
  if (raw.length > MODEL_LIMIT) {
    pointer = path.join(ctx.outputDir, `${call.id}.log`);
    try {
      await mkdir(ctx.outputDir, { recursive: true });
      await writeFile(pointer, raw, "utf8");
    } catch (err) {
      pointer = undefined;
      spillError = `\n[full output could not be saved: ${err instanceof Error ? err.message : String(err)}]`;
    }
  }
  const forModel = headTail(raw, MODEL_LIMIT, pointer);
  return {
    forModel: forModel.text + spillError,
    preview: headTail(raw, PREVIEW_LIMIT).text,
    isError,
    truncated: forModel.truncated,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

async function dispatch(
  ctx: ToolContext,
  call: ToolCall,
): Promise<{ output: string; exitCode?: number | null }> {
  if (call.name === "bash") {
    const input = parse(BashInput, call.input);
    if ("restart" in input) {
      ctx.bash.restart();
      return { output: "bash restarted" };
    }
    const r = await ctx.bash.run(input.command, ctx.commandTimeoutMs, ctx.signal);
    if (r.cancelled) throw new ToolError("command cancelled");
    if (r.timedOut) throw new ToolError(r.output);
    const status = r.exitCode === 0 ? "" : `\n[exit code: ${r.exitCode ?? "none"}]`;
    return { output: `${r.output}${status}` || "(no output)", exitCode: r.exitCode };
  }
  if (call.name === "str_replace_based_edit_tool") {
    return { output: await runEditor(ctx.root, parse(EditorInput, call.input)) };
  }
  throw new ToolError(`unknown tool: ${call.name}`);
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success)
    throw new ToolError(`invalid tool input: ${r.error.issues.map((i) => i.message).join("; ")}`);
  return r.data;
}

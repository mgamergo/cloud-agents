import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { confine, ToolError } from "./paths.ts";

/**
 * Handler for Anthropic's text editor tool (`text_editor_20250728`, named `str_replace_based_edit_tool`).
 * The model is trained on this exact command set; we only implement it. Every path goes through
 * `confine`, and every failure is a ToolError whose message is written for the model to act on.
 */
export const EditorInput = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("view"),
    path: z.string(),
    view_range: z.tuple([z.number().int(), z.number().int()]).optional(),
  }),
  z.object({ command: z.literal("create"), path: z.string(), file_text: z.string() }),
  z.object({
    command: z.literal("str_replace"),
    path: z.string(),
    old_str: z.string(),
    new_str: z.string().default(""),
  }),
  z.object({
    command: z.literal("insert"),
    path: z.string(),
    insert_line: z.number().int().nonnegative(),
    // `insert_text` in the 20250728 tool; older versions called it `new_str`.
    insert_text: z.string().optional(),
    new_str: z.string().optional(),
  }),
]);
export type EditorInput = z.infer<typeof EditorInput>;

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "dist", "build", "__pycache__"]);

export async function runEditor(root: string, input: EditorInput): Promise<string> {
  const file = await confine(root, input.path);
  const shown = path.relative(root, file) || ".";
  switch (input.command) {
    case "view":
      return view(root, file, shown, input.view_range);
    case "create": {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, input.file_text, "utf8");
      return `File created: ${shown}`;
    }
    case "str_replace": {
      const text = await readText(file, shown);
      const count = text.split(input.old_str).length - 1;
      if (input.old_str === "") throw new ToolError("old_str must not be empty");
      if (count === 0)
        throw new ToolError(`No match for old_str in ${shown}. Check whitespace and indentation.`);
      if (count > 1)
        throw new ToolError(
          `old_str matches ${count} places in ${shown}. Include more context so it is unique.`,
        );
      await writeFile(
        file,
        text.replace(input.old_str, () => input.new_str),
        "utf8",
      );
      return `Replaced 1 occurrence in ${shown}.`;
    }
    case "insert": {
      const insertion = input.insert_text ?? input.new_str;
      if (insertion === undefined) throw new ToolError("insert needs insert_text");
      const lines = (await readText(file, shown)).split("\n");
      if (input.insert_line > lines.length) {
        throw new ToolError(
          `insert_line ${input.insert_line} is past the end of ${shown} (${lines.length} lines)`,
        );
      }
      lines.splice(input.insert_line, 0, ...insertion.split("\n"));
      await writeFile(file, lines.join("\n"), "utf8");
      return `Inserted after line ${input.insert_line} in ${shown}.`;
    }
  }
}

async function readText(file: string, shown: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    throw new ToolError(`File not found: ${shown}`);
  }
}

async function view(root: string, file: string, shown: string, range?: [number, number]): Promise<string> {
  const info = await stat(file).catch(() => {
    throw new ToolError(`Path not found: ${shown}`);
  });
  if (info.isDirectory()) {
    const entries = await listTree(file, 2);
    return `Files in ${shown} (2 levels, hidden and build directories skipped):\n${entries.map((e) => path.relative(root, e)).join("\n")}`;
  }
  const lines = (await readFile(file, "utf8")).split("\n");
  const [start, end] = range ?? [1, lines.length];
  const last = end === -1 ? lines.length : Math.min(end, lines.length);
  if (start < 1 || start > last)
    throw new ToolError(`view_range [${start}, ${end}] is outside 1..${lines.length}`);
  return lines
    .slice(start - 1, last)
    .map((line, i) => `${String(start + i).padStart(6)}\t${line}`)
    .join("\n");
}

async function listTree(dir: string, depth: number): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    out.push(entry.isDirectory() ? `${full}/` : full);
    if (entry.isDirectory() && depth > 1) out.push(...(await listTree(full, depth - 1)));
  }
  return out;
}

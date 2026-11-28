import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BashSession } from "./bash.ts";
import { runEditor } from "./editor.ts";
import { runTool, type ToolContext } from "./index.ts";
import { confine, ToolError } from "./paths.ts";
import { headTail, previewInput } from "./truncate.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ca-tools-"));
});

describe("confine", () => {
  it("allows paths inside the workspace, including ones that do not exist yet", async () => {
    await expect(confine(root, "src/new/file.ts")).resolves.toBe(path.join(root, "src/new/file.ts"));
    await expect(confine(root, ".")).resolves.toBeTruthy();
  });

  it("rejects lexical escapes and absolute paths outside the root", async () => {
    await expect(confine(root, "../etc/passwd")).rejects.toThrow(ToolError);
    await expect(confine(root, "a/../../x")).rejects.toThrow(ToolError);
    await expect(confine(root, path.resolve(root, "..", "elsewhere"))).rejects.toThrow(ToolError);
  });

  it("rejects escapes through a symlinked directory", async (ctx) => {
    const outside = await mkdtemp(path.join(tmpdir(), "ca-outside-"));
    try {
      await symlink(outside, path.join(root, "link"), "dir");
    } catch {
      ctx.skip(); // creating symlinks needs extra privileges on Windows
    }
    await expect(confine(root, "link/secret.txt")).rejects.toThrow(/symlink/);
  });

  it("rejects a dangling symlink to a path outside the workspace", async (ctx) => {
    const outside = await mkdtemp(path.join(tmpdir(), "ca-outside-"));
    try {
      await symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    } catch {
      ctx.skip();
    }
    await expect(confine(root, "dangling.txt")).rejects.toThrow(/symlink/);
  });
});

describe("truncation", () => {
  it("keeps head and tail and says where the full text is", () => {
    const r = headTail(`${"a".repeat(100)}${"b".repeat(100)}`, 50, "/tmp/full.log");
    expect(r.truncated).toBe(true);
    expect(r.text.startsWith("a".repeat(25))).toBe(true);
    expect(r.text.endsWith("b".repeat(25))).toBe(true);
    expect(r.text).toContain("/tmp/full.log");
  });

  it("leaves short output alone and shortens long input strings for previews", () => {
    expect(headTail("short", 50)).toEqual({ text: "short", truncated: false });
    expect(previewInput({ file_text: "x".repeat(10) }, 4)).toEqual({ file_text: "xxxx… [10 chars]" });
  });
});

describe("text editor", () => {
  beforeEach(async () => {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src/a.js"), "one\ntwo\ntwo\nthree");
  });

  it("views a file with line numbers and a range", async () => {
    const out = await runEditor(root, { command: "view", path: "src/a.js", view_range: [2, 3] });
    expect(out).toBe("     2\ttwo\n     3\ttwo");
  });

  it("lists a directory", async () => {
    expect(await runEditor(root, { command: "view", path: "." })).toContain(path.join("src", "a.js"));
  });

  it("replaces exactly one occurrence and refuses ambiguous or missing matches", async () => {
    await runEditor(root, { command: "str_replace", path: "src/a.js", old_str: "one", new_str: "1" });
    expect(await readFile(path.join(root, "src/a.js"), "utf8")).toBe("1\ntwo\ntwo\nthree");
    await expect(
      runEditor(root, { command: "str_replace", path: "src/a.js", old_str: "two", new_str: "2" }),
    ).rejects.toThrow(/2 places/);
    await expect(
      runEditor(root, { command: "str_replace", path: "src/a.js", old_str: "nope", new_str: "" }),
    ).rejects.toThrow(/No match/);
  });

  it("does not interpret $ patterns in the replacement", async () => {
    await runEditor(root, { command: "str_replace", path: "src/a.js", old_str: "three", new_str: "$& $1" });
    expect(await readFile(path.join(root, "src/a.js"), "utf8")).toContain("$& $1");
  });

  it("creates files with parent directories and inserts lines", async () => {
    await runEditor(root, { command: "create", path: "deep/dir/b.txt", file_text: "x\ny" });
    await runEditor(root, {
      command: "insert",
      path: "deep/dir/b.txt",
      insert_line: 1,
      insert_text: "inserted",
    });
    expect(await readFile(path.join(root, "deep/dir/b.txt"), "utf8")).toBe("x\ninserted\ny");
  });
});

describe("runTool", () => {
  it("turns failures into is_error results instead of throwing", async () => {
    const ctx: ToolContext = {
      root,
      bash: new BashSession(root, {}),
      outputDir: path.join(root, ".out"),
      commandTimeoutMs: 1000,
    };
    const r = await runTool(ctx, {
      id: "t1",
      name: "str_replace_based_edit_tool",
      input: { command: "view", path: "../x" },
    });
    expect(r.isError).toBe(true);
    expect(r.forModel).toMatch(/escapes/);
    const bad = await runTool(ctx, { id: "t2", name: "nonexistent", input: {} });
    expect(bad).toMatchObject({ isError: true, forModel: "unknown tool: nonexistent" });
    const invalid = await runTool(ctx, {
      id: "t3",
      name: "str_replace_based_edit_tool",
      input: { command: "delete" },
    });
    expect(invalid.isError).toBe(true);
  });

  it("returns truncated output when the full output cannot be saved", async () => {
    const outputDir = path.join(root, "not-a-directory");
    await writeFile(outputDir, "");
    await writeFile(path.join(root, "large.txt"), "x".repeat(40_000));
    const r = await runTool(
      { root, bash: new BashSession(root, {}), outputDir, commandTimeoutMs: 1000 },
      {
        id: "t1",
        name: "str_replace_based_edit_tool",
        input: { command: "view", path: "large.txt" },
      },
    );
    expect(r).toMatchObject({ isError: false, truncated: true });
    expect(r.forModel).toContain("could not be saved");
  });
});

// The bash session relies on POSIX process groups; the sandbox is always Linux.
describe.skipIf(process.platform === "win32")("bash session", () => {
  it("keeps state between commands and reports exit codes", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    await bash.run("mkdir -p sub && cd sub && export FOO=bar", 5000);
    expect((await bash.run("pwd; echo $FOO", 5000)).output.trim()).toBe(`${path.join(root, "sub")}\nbar`);
    expect((await bash.run("false", 5000)).exitCode).toBe(1);
    expect((await bash.run("echo err >&2", 5000)).output.trim()).toBe("err");
    bash.kill();
  });

  it("does not let a command that reads stdin swallow the sentinel", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    expect((await bash.run("cat", 5000)).exitCode).toBe(0);
    bash.kill();
  });

  it("kills a command at its timeout and starts a fresh shell", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    const r = await bash.run("sleep 30", 300);
    expect(r.timedOut).toBe(true);
    expect((await bash.run("echo alive", 5000)).output.trim()).toBe("alive");
    bash.kill();
  });

  it("kills a cancelled command and starts a fresh shell", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    const ac = new AbortController();
    const pending = bash.run("sleep 30", 60_000, ac.signal);
    setTimeout(() => ac.abort(), 100);
    const result = await pending;
    const next = await bash.run("echo alive", 5000);
    bash.kill();
    expect(result.cancelled).toBe(true);
    expect(next.output.trim()).toBe("alive");
  }, 2000);

  it("decodes UTF-8 output", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    const r = await bash.run("printf 'h\\xc3\\xa9llo'", 5000);
    bash.kill();
    expect(r.output).toBe("héllo");
  });

  it("detects completion after reaching the capture limit", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    const r = await bash.run("head -c 5000000 /dev/zero | tr '\\0' 'a'; echo; echo done-marker", 10_000);
    bash.kill();
    expect(r).toMatchObject({ timedOut: false, exitCode: 0 });
    expect(r.output).toMatch(/\[\d+ bytes of output dropped\]$/);
  }, 12_000);

  it("kills background children when the shell exits", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    await bash.run("sleep 300 & echo $! > bgpid; exit", 5000);
    const pid = Number(await readFile(path.join(root, "bgpid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { interval: 100, timeout: 2000 });
  });

  it("cannot be tricked by output that imitates the sentinel", async () => {
    const bash = new BashSession(root, { PATH: process.env.PATH });
    const r = await bash.run("echo __CA_DONE_0000000000000000__0; echo after", 5000);
    expect(r.output).toContain("after");
    bash.kill();
  });
});

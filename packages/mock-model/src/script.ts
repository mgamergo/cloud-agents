/**
 * A scripted stand-in for the model. It reads the conversation it is sent and decides the next turn, so
 * the whole pipeline (agent loop, tools, events, diff, PR) runs end to end without an API key and without
 * spending money. Scenarios are picked by a marker in the task prompt:
 *
 *   (default)       inspect the repo; if it is the bundled fixture, fix the bug in src/math.js and test
 *   [mock:noop]     look around, then finish without changes (exercises the empty-diff path)
 *   [mock:chaos]    pause after cloning, then run the default fixture fix
 *   [mock:chaos-adoption] use a pause longer than the worker lease
 *   [mock:slow]     run `sleep` forever (exercises cancel, deadlines and stall detection)
 *   [mock:refuse]   stop with stop_reason "refusal"
 *   [mock:workflow] try to add a GitHub Actions workflow (exercises the finalizer's policy check)
 */

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export type MockTurn = { content: Block[]; stopReason: "end_turn" | "tool_use" | "refusal" };

type Msg = { role: string; content: unknown };
export type MockRequest = { messages: Msg[]; system?: unknown; tools?: unknown };

const bash = (id: string, command: string): Block => ({
  type: "tool_use",
  id,
  name: "bash",
  input: { command },
});
const edit = (id: string, input: Record<string, unknown>): Block => ({
  type: "tool_use",
  id,
  name: "str_replace_based_edit_tool",
  input,
});
const say = (text: string): Block => ({ type: "text", text });
const tools = (...content: Block[]): MockTurn => ({ content, stopReason: "tool_use" });
const finish = (text: string): MockTurn => ({ content: [say(text)], stopReason: "end_turn" });

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: { type?: string; text?: string; content?: unknown }) =>
      b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? textOf(b.content) : "",
    )
    .join("\n");
}

export function nextTurn(req: MockRequest): MockTurn {
  const prompt = textOf(req.messages[0]?.content);
  const turn = req.messages.filter((m) => m.role === "assistant").length; // turns already taken
  const lastResult = textOf(req.messages.at(-1)?.content);
  const id = (n: number) => `toolu_mock_${turn}_${n}`;

  if (prompt.includes("[mock:refuse]")) return { content: [], stopReason: "refusal" };

  if (prompt.includes("[mock:slow]")) {
    return tools(
      say(turn === 0 ? "This will take a while." : "Still working."),
      bash(id(0), "sleep 5 && echo tick"),
    );
  }

  if (prompt.includes("[mock:workflow]")) {
    if (turn === 0) {
      return tools(
        say("I'll add a CI workflow."),
        edit(id(0), {
          command: "create",
          path: ".github/workflows/ci.yml",
          file_text: "on: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
        }),
      );
    }
    return finish("Added a CI workflow at .github/workflows/ci.yml.");
  }

  const pause = prompt.includes("[mock:chaos-adoption]") ? 45 : prompt.includes("[mock:chaos]") ? 10 : 0;
  switch (turn) {
    case 0:
      return tools(
        say("I'll start by looking at the repository layout and how it is tested."),
        bash(
          id(0),
          `${pause ? `sleep ${pause} && ` : ""}git ls-files | head -50 && cat package.json 2>/dev/null`,
        ),
      );
    case 1:
      if (prompt.includes("[mock:noop]") || !lastResult.includes("src/math.js")) {
        return finish(
          "I inspected the repository. The scripted mock model only knows how to fix the bundled fixture repository, so I made no changes.",
        );
      }
      return tools(say("Let me run the tests to see what fails."), bash(id(0), "npm test 2>&1 | tail -25"));
    case 2:
      return tools(
        say("`add` returns the wrong result. Let me read the implementation."),
        edit(id(0), { command: "view", path: "src/math.js" }),
      );
    case 3:
      if (!lastResult.includes("return a - b;"))
        return finish("The implementation already looks correct; no change needed.");
      return tools(
        say("The bug is a subtraction where an addition belongs. Fixing it."),
        edit(id(0), {
          command: "str_replace",
          path: "src/math.js",
          old_str: "return a - b;",
          new_str: "return a + b;",
        }),
      );
    case 4:
      return tools(say("Re-running the tests."), bash(id(0), "npm test 2>&1 | tail -25"));
    default:
      if (!lastResult.includes("fail 0")) {
        return finish(
          "I changed `add` in `src/math.js`, but the test run still reports failures, so the fix is not verified.",
        );
      }
      return finish(
        [
          "Fixed `add` in `src/math.js`, which subtracted its arguments instead of adding them.",
          "",
          "Verification: `npm test` now passes (it failed before the change).",
        ].join("\n"),
      );
  }
}

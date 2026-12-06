import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages";
import type { RunEventDraft, RunSpec } from "@ca/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentError, classifyModelError, type ModelCall, runAgent, systemPrompt } from "./agent.ts";
import { BashSession } from "./tools/bash.ts";

type Block = BetaMessage["content"][number];
const SPEC: RunSpec = {
  runId: "0190c2a0-0000-7000-8000-000000000001",
  taskId: "0190c2a0-0000-7000-8000-000000000002",
  attempt: 1,
  repo: "acme/widgets",
  baseBranch: "main",
  prompt: "do the thing",
  maxTurns: 5,
  deadlineAt: new Date(Date.now() + 60_000).toISOString(),
};

function reply(stop: BetaMessage["stop_reason"], content: unknown[]): BetaMessage {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: content as Block[],
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
  } as unknown as BetaMessage;
}
const toolUse = (id: string, input: object) => ({
  type: "tool_use",
  id,
  name: "str_replace_based_edit_tool",
  input,
});

/** A model that plays back fixed replies and records every request it received. */
function scripted(replies: BetaMessage[]) {
  const requests: BetaMessageStreamParams[] = [];
  const call: ModelCall = async (params, _signal, onText) => {
    requests.push(structuredClone(params));
    const next = replies.shift();
    if (!next) throw new Error("script exhausted");
    onText("partial ");
    return next;
  };
  return { call, requests };
}

let root: string;
let events: RunEventDraft[];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ca-agent-"));
  await writeFile(path.join(root, "a.txt"), "hello");
  events = [];
});

const deps = (callModel: ModelCall, signal = new AbortController().signal, model?: string) => ({
  callModel,
  model,
  tools: {
    root,
    bash: new BashSession(root, {}),
    outputDir: path.join(root, ".out"),
    commandTimeoutMs: 1000,
  },
  emit: (e: RunEventDraft) => events.push(e),
  backpressure: async (_signal: AbortSignal) => {},
  signal,
});

describe("agent loop", () => {
  it("runs tools, returns all results in one user message, and stops at end_turn", async () => {
    const m = scripted([
      reply("tool_use", [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Editing." },
        toolUse("u1", { command: "str_replace", path: "a.txt", old_str: "hello", new_str: "bye" }),
        toolUse("u2", { command: "view", path: "../escape" }),
      ]),
      reply("end_turn", [{ type: "text", text: "All done." }]),
    ]);
    const result = await runAgent(SPEC, deps(m.call));

    expect(result).toEqual({ summary: "All done.", turns: 2 });
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("bye");

    const second = m.requests[1]?.messages ?? [];
    // The assistant turn goes back unchanged, thinking block included.
    expect(second[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "thinking" }, { type: "text" }, {}, {}],
    });
    // Both results arrive in a single user message; the failed one is marked, not dropped.
    expect(second[2]).toMatchObject({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "u1", is_error: false },
        { type: "tool_result", tool_use_id: "u2", is_error: true },
      ],
    });
    expect(events.map((e) => e.type)).toEqual([
      "message.delta",
      "usage",
      "message",
      "tool.call",
      "tool.result",
      "tool.call",
      "tool.result",
      "message.delta",
      "usage",
      "message",
    ]);
  });

  it("sends the Claude-only server fallback only for Claude model IDs", async () => {
    for (const [model, fallback] of [
      ["claude-opus-5-5", true],
      ["anthropic/claude-opus-4.5", true],
      ["qwen/qwen4-35b-a3b", false],
    ] as const) {
      const m = scripted([reply("end_turn", [{ type: "text", text: "ok" }])]);
      await runAgent(SPEC, deps(m.call, undefined, model));
      const request = m.requests[0];
      expect(request?.model).toBe(model);
      if (fallback) {
        expect(request).toMatchObject({
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        });
      } else {
        expect(request).not.toHaveProperty("betas");
        expect(request).not.toHaveProperty("fallbacks");
      }
    }
  });

  it("describes the tools as custom schemas for models without Anthropic tool types", async () => {
    for (const [model, typed] of [
      ["claude-opus-5-5", true],
      ["qwen/qwen4-35b-a3b", false],
    ] as const) {
      const m = scripted([reply("end_turn", [{ type: "text", text: "ok" }])]);
      await runAgent(SPEC, deps(m.call, undefined, model));
      const tools = m.requests[0]?.tools ?? [];
      expect(tools.map((t) => ("name" in t ? t.name : undefined))).toEqual([
        "bash",
        "str_replace_based_edit_tool",
      ]);
      for (const tool of tools) {
        expect("type" in tool).toBe(typed);
        expect("input_schema" in tool).toBe(!typed);
      }
    }
  });

  it("emits zero usage when a response omits usage or reports null counts", async () => {
    const end = { type: "text", text: "ok" };
    const responses = [
      { ...reply("end_turn", [end]), usage: undefined },
      {
        ...reply("end_turn", [end]),
        usage: {
          input_tokens: null,
          output_tokens: null,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
        },
      },
    ] as unknown as BetaMessage[];

    for (const response of responses) {
      events = [];
      const m = scripted([response]);
      await runAgent(SPEC, deps(m.call));
      expect(events.find((event) => event.type === "usage")?.payload).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
    }
  });

  it("sends a byte-identical prefix every turn, so prompt caching can hit", async () => {
    const m = scripted([
      reply("tool_use", [toolUse("u1", { command: "view", path: "a.txt" })]),
      reply("end_turn", [{ type: "text", text: "ok" }]),
    ]);
    await runAgent(SPEC, deps(m.call));
    const [a, b] = m.requests;
    expect(JSON.stringify(b?.tools)).toBe(JSON.stringify(a?.tools));
    expect(b?.system).toBe(a?.system);
    expect(b?.system).toBe(systemPrompt(SPEC));
    expect(b?.messages.slice(0, 1)).toEqual(a?.messages);
  });

  it("maps refusals, truncation and the turn limit onto error codes", async () => {
    await expect(runAgent(SPEC, deps(scripted([reply("refusal", [])]).call))).rejects.toMatchObject({
      code: "refused",
    });
    await expect(
      runAgent(SPEC, deps(scripted([reply("max_tokens", [toolUse("u", { command: "view" })])]).call)),
    ).rejects.toMatchObject({ code: "max_tokens" });
    const loop = Array.from({ length: 5 }, () =>
      reply("tool_use", [toolUse("u", { command: "view", path: "a.txt" })]),
    );
    await expect(runAgent(SPEC, deps(scripted(loop).call))).rejects.toBeInstanceOf(AgentError);
  });

  it("stops before the next turn once cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runAgent(SPEC, deps(scripted([]).call, ac.signal))).rejects.toThrow("cancelled");
  });
});

it("retries a model stream disconnected after the response started", () => {
  const socket = Object.assign(new Error("socket closed"), { code: "UND_ERR_SOCKET" });
  const stream = new Error("terminated", { cause: socket });
  const error = new Error("SDK stream error", { cause: stream });
  expect(classifyModelError(error).code).toBe("model_unavailable");
  expect(classifyModelError(new Error("invalid response")).code).toBe("agent_error");
});

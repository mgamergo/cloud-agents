import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readJson, serveMock } from "./handler.ts";
import { type MockRequest, nextTurn } from "./script.ts";

let server: Server;
let client: Anthropic;
beforeAll(async () => {
  server = createServer(async (req, res) => {
    await serveMock((await readJson(req)) as MockRequest, res);
  });
  await new Promise<void>((r) => server.listen(0, r));
  client = new Anthropic({
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    apiKey: "x",
    maxRetries: 0,
  });
});
afterAll(() => {
  server.close();
});

describe("mock model", () => {
  it("speaks the streaming wire format the real SDK parses", async () => {
    const texts: string[] = [];
    const stream = client.beta.messages.stream({
      model: "claude-opus-5-5",
      max_tokens: 100,
      messages: [{ role: "user", content: "fix it" }],
    });
    stream.on("text", (t) => texts.push(t));
    const msg = await stream.finalMessage();
    expect(msg.stop_reason).toBe("tool_use");
    const text = msg.content.find((b) => b.type === "text");
    expect(text?.type === "text" && text.text).toBe(texts.join(""));
    expect(texts.length).toBeGreaterThan(1);
    const tool = msg.content.find((b) => b.type === "tool_use");
    expect(tool).toMatchObject({ type: "tool_use", name: "bash", input: { command: expect.any(String) } });
    expect(msg.usage.cache_creation_input_tokens).toBeGreaterThan(0);
  });

  it.each([
    ["fail 0", "`npm test` now passes"],
    ["fail 1", "the fix is not verified"],
  ])("follows the bugfix script and reports the final result (%s)", (lastResult, summary) => {
    const user = (text: string) => ({ role: "user", content: [{ type: "tool_result", content: text }] });
    const conv: MockRequest["messages"] = [{ role: "user", content: "fix the test" }];
    const replies = [];
    const results = [
      "src/math.js\npackage.json",
      "1 failing",
      "     3\t  return a - b;",
      "Replaced",
      lastResult,
    ];
    for (const r of results) {
      const turn = nextTurn({ messages: conv });
      replies.push(turn);
      conv.push({ role: "assistant", content: turn.content }, user(r));
    }
    replies.push(nextTurn({ messages: conv }));
    expect(replies.map((t) => t.stopReason)).toEqual([
      "tool_use",
      "tool_use",
      "tool_use",
      "tool_use",
      "tool_use",
      "end_turn",
    ]);
    expect(replies.at(-1)?.content).toEqual([{ type: "text", text: expect.stringContaining(summary) }]);
  });

  it("refuses and loops on request", () => {
    expect(nextTurn({ messages: [{ role: "user", content: "x [mock:refuse]" }] }).stopReason).toBe("refusal");
    expect(nextTurn({ messages: [{ role: "user", content: "x [mock:slow]" }] }).stopReason).toBe("tool_use");
  });
});

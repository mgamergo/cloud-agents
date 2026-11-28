import { randomBytes } from "node:crypto";
import type { MockRequest, MockTurn } from "./script.ts";

export type MockUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

const tokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Plausible usage numbers: everything before the last message counts as a cache read (as it would with
 * automatic prompt caching), the last message as a cache write, and a small uncached remainder.
 */
export function estimateUsage(req: MockRequest, turn: MockTurn): MockUsage {
  const prefix = JSON.stringify([req.tools ?? [], req.system ?? "", req.messages.slice(0, -1)]);
  const last = JSON.stringify(req.messages.at(-1) ?? "");
  const out = JSON.stringify(turn.content);
  const first = req.messages.length <= 1;
  return {
    input_tokens: 3,
    cache_read_input_tokens: first ? 0 : tokens(prefix),
    cache_creation_input_tokens: first ? tokens(prefix) + tokens(last) : tokens(last),
    output_tokens: Math.max(1, tokens(out)),
  };
}

function chunks(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [""];
}

/**
 * Encodes one turn as the server-sent events of the streaming Messages API: message_start, then for each
 * content block a start, deltas (text_delta or input_json_delta) and a stop, then message_delta with the
 * stop reason and output usage, then message_stop. The official SDK's stream parser consumes this as-is.
 */
export function* sseEvents(turn: MockTurn, usage: MockUsage, model: string): Generator<string> {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  yield ev("message_start", {
    message: {
      id: `msg_mock_${randomBytes(8).toString("hex")}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { ...usage, output_tokens: 1 },
    },
  });
  for (const [index, block] of turn.content.entries()) {
    if (block.type === "text") {
      yield ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      for (const text of chunks(block.text, 12))
        yield ev("content_block_delta", { index, delta: { type: "text_delta", text } });
    } else {
      yield ev("content_block_start", {
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      for (const partial_json of chunks(JSON.stringify(block.input), 40)) {
        yield ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } });
      }
    }
    yield ev("content_block_stop", { index });
  }
  yield ev("message_delta", {
    delta: { stop_reason: turn.stopReason, stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  yield ev("message_stop", {});
}

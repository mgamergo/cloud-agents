import { describe, expect, it, vi } from "vitest";
import { MAX_SSE_LINE_LENGTH, SseUsageMeter, usageFromMessage } from "./metering.ts";

describe("SseUsageMeter", () => {
  it("carries partial lines across chunks and keeps the latest cumulative counts", () => {
    const meter = new SseUsageMeter();
    meter.push("event: message_start\r\nda");
    meter.push(
      'ta: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,' +
        '"cache_read_input_tokens":40,"cache_creation_input_tokens":10}}}\r\n\r\n',
    );
    expect(meter.usage).toEqual({
      inputTokens: 100,
      outputTokens: 1,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
    });

    meter.push(
      'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":130,"output_tokens":5,' +
        '"cache_read_input_tokens":0,"cache_creation_input_tokens":15}}\n\n',
    );
    meter.push("data: {broken JSON}\n\n");
    expect(meter.usage.outputTokens).toBe(5);

    meter.push('data: {"type":"message_delta","usage":{"output_tokens":1');
    expect(meter.usage.outputTokens).toBe(5);
    meter.push('2}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
    expect(meter.usage).toEqual({
      inputTokens: 130,
      outputTokens: 12,
      cacheReadTokens: 0,
      cacheWriteTokens: 15,
    });
  });

  it("treats null counts as zero and retains counts missing from cumulative deltas", () => {
    const meter = new SseUsageMeter();
    meter.push(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":null,"output_tokens":1,' +
        '"cache_read_input_tokens":40,"cache_creation_input_tokens":null}}}\n\n',
    );
    expect(meter.usage).toEqual({
      inputTokens: 0,
      outputTokens: 1,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });

    meter.push('data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n');
    expect(meter.usage).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });

    meter.push(
      'data: {"type":"message_delta","usage":{"output_tokens":null,"cache_read_input_tokens":null,' +
        '"cache_creation_input_tokens":null}}\n\n',
    );
    expect(meter.usage).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });
  });

  it("discards an overlong partial line and resumes metering at the next line", () => {
    const meter = new SseUsageMeter();
    const start = 'data: {"type":"message_start","message":{"usage":{"input_tokens":57}}}';
    meter.push(`${start.padEnd(MAX_SSE_LINE_LENGTH)}\n`);
    expect(meter.usage.inputTokens).toBe(57);

    const overlong = 'data: {"type":"message_delta","usage":{"input_tokens":99}}';
    meter.push(overlong.padEnd(MAX_SSE_LINE_LENGTH));
    meter.push(" ");
    meter.push("\n");
    expect(meter.usage.inputTokens).toBe(57);

    meter.push('data: {"type":"message_delta","usage":{"output_tokens":12}}\n');
    expect(meter.usage).toMatchObject({ inputTokens: 57, outputTokens: 12 });
  });

  it("discards an overlong complete line and meters later lines in the same chunk", () => {
    const meter = new SseUsageMeter();
    const overlong = 'data: {"type":"message_start","message":{"usage":{"input_tokens":99}}}';
    const delta = 'data: {"type":"message_delta","usage":{"output_tokens":12}}';
    meter.push(`${overlong.padEnd(MAX_SSE_LINE_LENGTH + 1)}\n${delta}\n`);
    expect(meter.usage).toMatchObject({ inputTokens: 0, outputTokens: 12 });
  });

  it("fires onFirstContent once on the first content_block_delta, not on message_start", () => {
    const onFirstContent = vi.fn();
    const meter = new SseUsageMeter(onFirstContent);
    meter.push('data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n');
    expect(onFirstContent).not.toHaveBeenCalled();
    meter.push('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n');
    meter.push('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"!"}}\n');
    expect(onFirstContent).toHaveBeenCalledTimes(1);
  });
});

describe("usageFromMessage", () => {
  it("reads JSON usage and defaults absent counts to zero", () => {
    expect(
      usageFromMessage({
        usage: {
          input_tokens: 9,
          output_tokens: 7,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: 3,
        },
      }),
    ).toEqual({ inputTokens: 9, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 3 });
    expect(
      usageFromMessage({
        usage: {
          input_tokens: "9",
          output_tokens: null,
          cache_creation_input_tokens: null,
        },
      }),
    ).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(usageFromMessage({ type: "error" })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});

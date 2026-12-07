import type { Queryable } from "@ca/db";
import { z } from "zod";

/** Token counts reported for one model request. */
export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

// Usage events are small JSON objects. Leave room for text and tool deltas in the same stream.
export const MAX_SSE_LINE_LENGTH = 1024 * 1024;

const tokenCount = z.number().int().nonnegative().nullish().catch(undefined);
const usageSchema = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_read_input_tokens: tokenCount,
  cache_creation_input_tokens: tokenCount,
});
const messageSchema = z.object({ usage: usageSchema.nullish() });
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_start"), message: messageSchema }),
  z.object({ type: z.literal("message_delta"), usage: usageSchema.nullish() }),
  z.object({ type: z.literal("content_block_delta") }),
]);

function mergeCount(value: number | null | undefined, previous?: number): number {
  // OpenRouter reports unsupported counts (notably cache creation) as null. A cumulative count cannot
  // legitimately regress to zero, so null means "not reported": keep the last numeric count if there is
  // one, otherwise meter it as zero. A missing field likewise means the upstream did not repeat it.
  return value ?? previous ?? 0;
}

function mergeUsage(usage?: z.infer<typeof usageSchema> | null, previous?: Usage): Usage {
  return {
    inputTokens: mergeCount(usage?.input_tokens, previous?.inputTokens),
    outputTokens: mergeCount(usage?.output_tokens, previous?.outputTokens),
    cacheReadTokens: mergeCount(usage?.cache_read_input_tokens, previous?.cacheReadTokens),
    cacheWriteTokens: mergeCount(usage?.cache_creation_input_tokens, previous?.cacheWriteTokens),
  };
}

/** Reads initial counts from message_start and replaces them with cumulative counts from message_delta. */
export class SseUsageMeter {
  // An overlong line is ignored through its next newline. Forwarding and past usage are unaffected.
  #partial: string | null = "";
  #usage = mergeUsage();
  #onFirstContent: (() => void) | undefined;

  constructor(onFirstContent?: () => void) {
    this.#onFirstContent = onFirstContent;
  }

  /** Accepts the next decoded chunk, including any partial SSE lines. */
  push(chunk: string): void {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const partEnd = end === -1 ? chunk.length : end;
      if (this.#partial !== null) {
        this.#partial =
          this.#partial.length + partEnd - start <= MAX_SSE_LINE_LENGTH
            ? this.#partial + chunk.slice(start, partEnd)
            : null;
      }
      if (end === -1) return;
      const line = this.#partial;
      this.#partial = "";
      start = end + 1;
      if (!line?.startsWith("data:")) continue;
      let data: unknown;
      try {
        data = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      const event = eventSchema.safeParse(data);
      if (!event.success) continue;
      if (event.data.type === "content_block_delta") {
        const cb = this.#onFirstContent;
        this.#onFirstContent = undefined;
        cb?.();
        continue;
      }
      this.#usage =
        event.data.type === "message_start"
          ? mergeUsage(event.data.message.usage)
          : mergeUsage(event.data.usage, this.#usage);
    }
  }

  /** The most recent reported count for each field. */
  get usage(): Usage {
    return { ...this.#usage };
  }
}

/** Reads usage from a non-streaming Messages API response. */
export function usageFromMessage(body: unknown): Usage {
  return mergeUsage(messageSchema.safeParse(body).data?.usage);
}

/** Atomically increments the run counters for a completed or interrupted model call. */
export async function addUsage(q: Queryable, runId: string, u: Usage): Promise<void> {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = u;
  if (!inputTokens && !outputTokens && !cacheReadTokens && !cacheWriteTokens) return;
  await q.query(
    `UPDATE runs SET input_tokens = input_tokens + $2, output_tokens = output_tokens + $3,
                     cache_read_tokens = cache_read_tokens + $4, cache_write_tokens = cache_write_tokens + $5
       WHERE id = $1`,
    [runId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens],
  );
}

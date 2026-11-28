import type { Queryable } from "@ca/db";
import { z } from "zod";

/** Token counts reported for one model request. */
export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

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
]);

function mergeUsage(usage?: z.infer<typeof usageSchema> | null, previous?: Usage): Usage {
  return {
    inputTokens: usage?.input_tokens ?? previous?.inputTokens ?? 0,
    outputTokens: usage?.output_tokens ?? previous?.outputTokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? previous?.cacheReadTokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? previous?.cacheWriteTokens ?? 0,
  };
}

/** Reads initial counts from message_start and replaces them with cumulative counts from message_delta. */
export class SseUsageMeter {
  #partial = "";
  #usage = mergeUsage();

  /** Accepts the next decoded chunk, including any partial SSE lines. */
  push(chunk: string): void {
    const lines = (this.#partial + chunk).split("\n");
    this.#partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      let data: unknown;
      try {
        data = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      const event = eventSchema.safeParse(data);
      if (!event.success) continue;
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

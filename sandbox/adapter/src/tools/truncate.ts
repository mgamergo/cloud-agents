/** Characters of one tool result sent back to the model. */
export const MODEL_LIMIT = 16_000;
/** Characters of one tool result shown in the transcript event. Smaller: the UI only needs a preview. */
export const PREVIEW_LIMIT = 4_000;

export type Shaped = { text: string; truncated: boolean };

/**
 * Keeps the head and the tail of a long output. Builds and test runs put the useful lines at the start
 * (the command) and the end (the error and the summary). `pointer` tells the model where the full text is,
 * so it can fetch the middle with grep or sed if it needs to, instead of paying for 4 MB on every turn.
 */
export function headTail(output: string, limit: number, pointer?: string): Shaped {
  if (output.length <= limit) return { text: output, truncated: false };
  const half = Math.floor(limit / 2);
  const omitted = output.length - 2 * half;
  const where = pointer
    ? ` Full output saved at ${pointer}. Use grep or sed -n on that file to see specific parts.`
    : "";
  return {
    text: `${output.slice(0, half)}\n\n[... ${omitted} characters omitted.${where} ...]\n\n${output.slice(-half)}`,
    truncated: true,
  };
}

/** Shortens long string values inside a tool input (file contents, mostly) for the transcript. */
export function previewInput(input: unknown, limit = PREVIEW_LIMIT): unknown {
  if (typeof input === "string")
    return input.length > limit ? `${input.slice(0, limit)}… [${input.length} chars]` : input;
  if (Array.isArray(input)) return input.map((v) => previewInput(v, limit));
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, previewInput(v, limit)]));
  }
  return input;
}

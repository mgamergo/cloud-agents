import { DEFAULT_AGENT_MODEL, modelCatalogEntry } from "./model.ts";

export type Prices = {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
};

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

/** Prices for a catalog model. Unknown rows conservatively fall back to the configured/default Claude table. */
export function pricesForModel(
  model: string | null | undefined,
  fallbackModel = DEFAULT_AGENT_MODEL,
): Prices {
  const found =
    modelCatalogEntry(model ?? fallbackModel) ??
    modelCatalogEntry(fallbackModel) ??
    modelCatalogEntry(DEFAULT_AGENT_MODEL);
  if (!found) throw new Error("default model is missing from the model catalog");
  const { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok } = found;
  return { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok };
}

export function costUsd(u: TokenUsage, model?: string | null, fallbackModel = DEFAULT_AGENT_MODEL): number {
  const p = pricesForModel(model, fallbackModel);
  const usd =
    (u.inputTokens * p.inputPerMTok +
      u.outputTokens * p.outputPerMTok +
      u.cacheReadTokens * p.cacheReadPerMTok +
      u.cacheWriteTokens * p.cacheWritePerMTok) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

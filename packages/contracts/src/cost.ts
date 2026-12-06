/**
 * USD per million tokens. Prices change: this is the default table for the default Claude model.
 * Source: Anthropic's published pricing for Claude Opus 5.5. Other models need provider-specific
 * pricing before their cost figures can be treated as exact. Cache writes (5-minute TTL) are billed
 * at 1.25x the input price.
 */
export const DEFAULT_PRICES = {
  inputPerMTok: 4,
  outputPerMTok: 20,
  cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 5,
} as const;

export type Prices = { [K in keyof typeof DEFAULT_PRICES]: number };

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export function costUsd(u: TokenUsage, p: Prices = DEFAULT_PRICES): number {
  const usd =
    (u.inputTokens * p.inputPerMTok +
      u.outputTokens * p.outputPerMTok +
      u.cacheReadTokens * p.cacheReadPerMTok +
      u.cacheWriteTokens * p.cacheWritePerMTok) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

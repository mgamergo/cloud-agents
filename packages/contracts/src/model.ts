import { z } from "zod";

/** The model used when no deployment override is configured. */
export const DEFAULT_AGENT_MODEL = "claude-opus-5-5";

/** A non-empty model identifier, trimmed before use. */
export const AgentModel = z.string().trim().min(1).default(DEFAULT_AGENT_MODEL);

export type ModelCatalogEntry = {
  /** The exact Anthropic-compatible Messages API model id. */
  id: string;
  label: string;
  blurb: string;
  /** Hex color used as the model's identity across the control plane. */
  hue: string;
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
  /** USD per million cached-input read/write tokens. Zero where the provider does not meter them. */
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
};

function entry(
  id: string,
  label: string,
  blurb: string,
  hue: string,
  inputPerMTok: number,
  outputPerMTok: number,
  cache: Pick<ModelCatalogEntry, "cacheReadPerMTok" | "cacheWritePerMTok"> = {
    cacheReadPerMTok: 0,
    cacheWritePerMTok: 0,
  },
): ModelCatalogEntry {
  return { id, label, blurb, hue, inputPerMTok, outputPerMTok, ...cache };
}

/** Models the control plane knows how to present and price. OpenRouter prices were captured in USD. */
export const MODEL_CATALOG = [
  entry("qwen/qwen4-35b-a3b", "Qwen4 35B", "Alibaba's open mixture-of-experts model", "#7C5CFF", 0.06, 0.36, {
    cacheReadPerMTok: 0.003,
    cacheWritePerMTok: 0,
  }),
  entry(
    "deepseek/deepseek-v4.1-flash",
    "DeepSeek V4.1 Flash",
    "DeepSeek's fast model, with a 1M-token context",
    "#2F7BFF",
    0.05,
    0.48,
    { cacheReadPerMTok: 0.018, cacheWritePerMTok: 0 },
  ),
  entry("google/gemma-4-26b-a4b-it", "Gemma 4 26B", "Google's open model", "#F2A516", 0.068, 0.225, {
    cacheReadPerMTok: 0.0375,
    cacheWritePerMTok: 0,
  }),
  entry(
    "z-ai/glm-5.3-flash",
    "GLM 5.3 Flash",
    "Z.ai's fast model, with a 1M-token context",
    "#12B886",
    0.15,
    0.5,
    {
      cacheReadPerMTok: 0.03,
      cacheWritePerMTok: 0,
    },
  ),
  entry(
    "mistralai/mistral-small-2603",
    "Mistral Small",
    "Mistral's small general-purpose model",
    "#FF6B3D",
    0.15,
    0.6,
    { cacheReadPerMTok: 0.015, cacheWritePerMTok: 0 },
  ),
  entry("openai/gpt-oss-120b", "gpt-oss 120B", "OpenAI's open-weight model", "#475467", 0.09, 0.36),
  entry(
    DEFAULT_AGENT_MODEL,
    "Claude Opus 5.5",
    "Anthropic's most capable model",
    "#D97757",
    4,
    20,
    // Claude prompt caching: cache reads are 0.1x input and 5-minute writes 1.25x input.
    { cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 },
  ),
] as const satisfies readonly ModelCatalogEntry[];

const catalogById = new Map(MODEL_CATALOG.map((model) => [model.id, model]));

export function modelCatalogEntry(id: string): ModelCatalogEntry | undefined {
  return catalogById.get(id);
}

/**
 * Parses AGENT_MODELS. An unset value means only AGENT_MODEL is offered. Entries must be catalog ids;
 * rejecting unknown ids at startup prevents a deployment from advertising a model with wrong pricing.
 */
export function parseModelAllowlist(
  value: string | undefined,
  fallbackModel = DEFAULT_AGENT_MODEL,
): string[] {
  const explicit = value !== undefined && value.trim() !== "";
  const ids = (explicit ? value : fallbackModel).split(",").map((id) => id.trim());
  if (ids.some((id) => id.length === 0)) throw new Error("AGENT_MODELS contains an empty model id");
  if (explicit) {
    const unknown = ids.filter((id) => !catalogById.has(id));
    if (unknown.length)
      throw new Error(`unknown AGENT_MODELS id${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
  return [...new Set(ids)];
}

/**
 * Matches Anthropic's direct model IDs (`claude-...`) and proxied IDs whose final provider segment is
 * Claude (`anthropic/claude-...`), without matching unrelated names that merely contain "claude".
 */
export function isClaudeModel(model: string): boolean {
  return /(?:^|\/)claude(?:[-.]|$)/i.test(model);
}

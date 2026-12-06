import { z } from "zod";

/** The model used when no deployment override is configured. */
export const DEFAULT_AGENT_MODEL = "claude-opus-5-5";

/** A non-empty model identifier, trimmed before use. */
export const AgentModel = z.string().trim().min(1).default(DEFAULT_AGENT_MODEL);

/**
 * Matches Anthropic's direct model IDs (`claude-...`) and proxied IDs whose final provider segment is
 * Claude (`anthropic/claude-...`), without matching unrelated names that merely contain "claude".
 */
export function isClaudeModel(model: string): boolean {
  return /(?:^|\/)claude(?:[-.]|$)/i.test(model);
}

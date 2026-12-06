import { describe, expect, it } from "vitest";
import { AgentModel, DEFAULT_AGENT_MODEL, isClaudeModel } from "./model.ts";

describe("AgentModel", () => {
  it("defaults to the Claude model and trims configured model IDs", () => {
    expect(AgentModel.parse(undefined)).toBe(DEFAULT_AGENT_MODEL);
    expect(AgentModel.parse("  qwen/qwen4-35b-a3b  ")).toBe("qwen/qwen4-35b-a3b");
    expect(AgentModel.safeParse("   ").success).toBe(false);
  });
});

describe("isClaudeModel", () => {
  it("matches direct and proxied Claude model IDs only", () => {
    expect(isClaudeModel("claude-opus-5-5")).toBe(true);
    expect(isClaudeModel("anthropic/claude-opus-4.5")).toBe(true);
    expect(isClaudeModel("qwen/qwen4-35b-a3b")).toBe(false);
    expect(isClaudeModel("acme/notclaude-opus")).toBe(false);
    expect(isClaudeModel("acme/claudeish")).toBe(false);
  });
});

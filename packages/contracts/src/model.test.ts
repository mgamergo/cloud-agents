import { describe, expect, it } from "vitest";
import { CreateTaskBody } from "./api.ts";
import { AgentModel, DEFAULT_AGENT_MODEL, isClaudeModel, parseModelAllowlist } from "./model.ts";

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

describe("parseModelAllowlist", () => {
  it("defaults to the deployment model and deduplicates configured catalog ids", () => {
    expect(parseModelAllowlist(undefined, "qwen/qwen4-35b-a3b")).toEqual(["qwen/qwen4-35b-a3b"]);
    expect(parseModelAllowlist(" qwen/qwen4-35b-a3b,openai/gpt-oss-120b,qwen/qwen4-35b-a3b ")).toEqual([
      "qwen/qwen4-35b-a3b",
      "openai/gpt-oss-120b",
    ]);
  });

  it("rejects empty and unknown ids", () => {
    expect(() => parseModelAllowlist("qwen/qwen4-35b-a3b,,openai/gpt-oss-120b")).toThrow(/empty/);
    expect(() => parseModelAllowlist("not-a-model")).toThrow(/unknown/);
  });
});

describe("fan-out create validation", () => {
  const base = { repo: "owner/repo", prompt: "Fix it" };
  it("accepts one to four distinct models and rejects duplicates or more than four", () => {
    expect(CreateTaskBody.safeParse({ ...base, models: ["qwen/qwen4-35b-a3b"] }).success).toBe(true);
    expect(CreateTaskBody.safeParse({ ...base, models: ["a", "a"] }).success).toBe(false);
    expect(CreateTaskBody.safeParse({ ...base, models: ["a", "b", "c", "d", "e"] }).success).toBe(false);
    expect(CreateTaskBody.safeParse({ ...base, models: [] }).success).toBe(false);
  });
});

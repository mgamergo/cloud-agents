import { DEFAULT_AGENT_MODEL } from "@ca/contracts";
import { describe, expect, it } from "vitest";
import { adapterEnvSchema } from "./config.ts";

const required = {
  RUN_ID: crypto.randomUUID(),
  RUN_TOKEN: "run-token",
  GATEWAY_URL: "ws://gateway:8080",
  LLM_BASE_URL: "http://proxy:8080/llm",
  GIT_BASE_URL: "http://proxy:8080/git",
};

describe("adapter environment", () => {
  it("defaults AGENT_MODEL to the Claude model and accepts an override", () => {
    expect(adapterEnvSchema.parse(required).AGENT_MODEL).toBe(DEFAULT_AGENT_MODEL);
    expect(adapterEnvSchema.parse({ ...required, AGENT_MODEL: "qwen/qwen4-35b-a3b" }).AGENT_MODEL).toBe(
      "qwen/qwen4-35b-a3b",
    );
    expect(adapterEnvSchema.safeParse({ ...required, AGENT_MODEL: " " }).success).toBe(false);
  });
});

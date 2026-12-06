import { describe, expect, it } from "vitest";
import { clerkConfigFromEnv } from "./clerk";

describe("clerkConfigFromEnv", () => {
  it("is enabled only when both build-time settings are present", () => {
    expect(
      clerkConfigFromEnv({
        VITE_CLERK_PUBLISHABLE_KEY: " pk_test_example ",
        VITE_CLERK_JWT_TEMPLATE: " cloud-agents ",
      }),
    ).toEqual({ publishableKey: "pk_test_example", jwtTemplate: "cloud-agents" });
    expect(clerkConfigFromEnv({ VITE_CLERK_PUBLISHABLE_KEY: "pk_test_example" })).toBeNull();
    expect(clerkConfigFromEnv({ VITE_CLERK_JWT_TEMPLATE: "cloud-agents" })).toBeNull();
    expect(clerkConfigFromEnv({})).toBeNull();
  });
});

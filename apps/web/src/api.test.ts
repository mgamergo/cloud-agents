import { afterEach, describe, expect, it, vi } from "vitest";
import { oidcLogin } from "./api";

afterEach(() => vi.unstubAllGlobals());

describe("oidcLogin", () => {
  it("posts the provider token as a same-origin bearer token", async () => {
    const fetchMock = vi.fn(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ id: "oidc:alice", name: "Alice" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(oidcLogin("clerk.jwt.token")).resolves.toEqual({ id: "oidc:alice", name: "Alice" });
    expect(fetchMock).toHaveBeenCalledWith("/v1/auth/oidc", {
      method: "POST",
      credentials: "same-origin",
      headers: { Authorization: "Bearer clerk.jwt.token" },
    });
  });
});

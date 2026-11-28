import { describe, expect, it } from "vitest";
import { extractToken, RunTokenError, signRunToken, verifyRunToken } from "./run-token.ts";

const SECRET = "x".repeat(32);
const RUN = "0190c2a0-0000-7000-8000-000000000001";

describe("run tokens", () => {
  it("round-trips the run id", async () => {
    const token = await signRunToken(SECRET, RUN, new Date(Date.now() + 60_000));
    expect((await verifyRunToken(SECRET, token)).runId).toBe(RUN);
  });

  it("rejects expired tokens, wrong keys and garbage", async () => {
    const expired = await signRunToken(SECRET, RUN, new Date(Date.now() - 60_000));
    await expect(verifyRunToken(SECRET, expired)).rejects.toThrow(RunTokenError);
    const other = await signRunToken("y".repeat(32), RUN, new Date(Date.now() + 60_000));
    await expect(verifyRunToken(SECRET, other)).rejects.toThrow(RunTokenError);
    await expect(verifyRunToken(SECRET, "not-a-jwt")).rejects.toThrow(RunTokenError);
    await expect(verifyRunToken(SECRET, undefined)).rejects.toThrow(RunTokenError);
  });

  it("extracts tokens from every header style a sandbox client uses", () => {
    expect(extractToken({ "x-api-key": "a" })).toBe("a");
    expect(extractToken({ authorization: "Bearer b" })).toBe("b");
    const basic = Buffer.from("x:c").toString("base64");
    expect(extractToken({ authorization: `Basic ${basic}` })).toBe("c");
    expect(extractToken({})).toBeNull();
  });
});

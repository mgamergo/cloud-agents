import { generateKeyPairSync, verify } from "node:crypto";
import { isRetryable } from "@ca/contracts";
import { describe, expect, it } from "vitest";
import { githubError, gitRemoteError } from "./finalize-errors.ts";
import { resultBranch } from "./finalize-git.ts";
import { appCredential, repoParts } from "./github.ts";
import {
  checkPatch,
  checkPullRequestText,
  checkStaged,
  MAX_BINARY_FILES,
  MAX_PATCH_BYTES,
} from "./policy.ts";
import { parseTranscript } from "./transcript.ts";

const run = "1092327b-66e5-45ce-81b2-c7ad7e6004a0";

it("uses the complete run ID to name the branch", () => {
  expect(resultBranch(run)).toBe(`agent/${run}`);
  expect(resultBranch("1092327b-86e5-45ce-81b2-c7ad7e6004a0")).not.toBe(resultBranch(run));
});

describe("publish policy", () => {
  it.each([
    [".github/workflows/deploy.yml", "policy_workflow_change"],
    [".GiThUb/actions/build/action.yml", "policy_workflow_change"],
    [".github/CODEOWNERS", "policy_codeowners_change"],
    ["docs/CODEOWNERS", "policy_codeowners_change"],
    [".gitmodules", "policy_gitmodules_change"],
    [".github/branch_protection.yml", "policy_branch_protection_change"],
  ])("rejects %s with a distinct non-retryable code", (path, code) => {
    expect(() => checkStaged([path], 0, "")).toThrow(expect.objectContaining({ code }));
  });

  it("rejects credentials on added lines without exposing the match", () => {
    const token = "ghp_TEST".padEnd(40, "A");
    expect(() => checkStaged(["src/a"], 0, `+${token}`)).toThrow(
      expect.objectContaining({
        code: "policy_secret_detected",
        message: "Patch adds a possible credential",
      }),
    );
    expect(() => checkStaged(["src/a"], 0, `-${token}\n+return 1;`)).not.toThrow();
    expect(() => checkStaged(["src/a"], 0, '+  "api_key": "a-long-placeholder-value"')).toThrow(
      expect.objectContaining({ code: "policy_secret_detected" }),
    );
  });

  it.each(["literal +6000000", "delta  1", "literal 12abc", "literal 1 trailing"])(
    "rejects the binary hunk header %j that Git would still parse",
    (header) => {
      expect(() => checkPatch(`GIT binary patch\n${header}\n`)).toThrow(
        expect.objectContaining({ code: "policy_binary_limit" }),
      );
    },
  );

  it("rejects pull request text carrying a possible credential", () => {
    expect(() => checkPullRequestText("Fix the test")).not.toThrow();
    expect(() => checkPullRequestText(`Use key AKIA${"A".repeat(16)} for this`)).toThrow(
      expect.objectContaining({ code: "policy_secret_detected" }),
    );
  });

  it("checks patch size in bytes and caps binary files and individual binary hunks", () => {
    expect(() => checkPatch("é".repeat(MAX_PATCH_BYTES / 2))).not.toThrow();
    expect(() => checkPatch(`${"é".repeat(MAX_PATCH_BYTES / 2)}a`)).toThrow(
      expect.objectContaining({ code: "diff_too_large" }),
    );
    expect(() => checkPatch(`GIT binary patch\nliteral ${MAX_PATCH_BYTES + 1}\n`)).toThrow(
      expect.objectContaining({ code: "policy_binary_limit" }),
    );
    expect(() => checkStaged(["assets/logo.png"], MAX_BINARY_FILES, "")).not.toThrow();
    expect(() => checkStaged(["assets/logo.png"], MAX_BINARY_FILES + 1, "")).toThrow(
      expect.objectContaining({ code: "policy_binary_limit" }),
    );
  });

  it("rejects a traversal-shaped repository name before making any request", () => {
    expect(() => repoParts("../widgets")).toThrow("Invalid repository name");
    expect(repoParts("acme/sample-repo")).toEqual(["acme", "sample-repo"]);
  });
});

it("distinguishes transient HTTP and Git failures from permanent errors", () => {
  expect(githubError(503)).toMatchObject({ code: "github_unavailable", retry: true });
  expect(githubError(429).retry).toBe(true);
  expect(githubError(403, true).retry).toBe(true);
  expect(githubError(403)).toMatchObject({ code: "github_access_denied", retry: false });
  expect(githubError(422)).toMatchObject({ code: "github_rejected", retry: false });
  expect(githubError(422, false, true)).toMatchObject({ code: "github_unavailable", retry: true });
  expect(gitRemoteError("push", "fatal: returned error: 502").retry).toBe(true);
  expect(gitRemoteError("fetch", "Could not resolve host").retry).toBe(true);
  expect(gitRemoteError("push", "[remote rejected] hook declined").retry).toBe(false);
  expect(isRetryable("policy_secret_detected")).toBe(false);
  expect(isRetryable("github_unavailable")).toBe(false);
});

it("signs an RS256 App JWT without exposing key material", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const make = appCredential("123", privateKey.export({ type: "pkcs1", format: "pem" }).toString());
  const [header, payload, signature] = make().split(".");
  expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toMatchObject({ alg: "RS256" });
  expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString())).toMatchObject({ iss: "123" });
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature ?? "", "base64url"),
    ),
  ).toBe(true);
});

it("accepts persistable events only for the run owning the transcript", () => {
  const event = {
    runId: run,
    seq: 1,
    ts: new Date().toISOString(),
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: "run log" },
  };
  expect(parseTranscript(run, `${JSON.stringify(event)}\n`)).toEqual([event]);
  expect(() => parseTranscript(crypto.randomUUID(), JSON.stringify(event))).toThrow("Invalid transcript");
  expect(() =>
    parseTranscript(
      run,
      JSON.stringify({
        ...event,
        type: "message.delta",
        ephemeral: true,
        payload: { messageId: "m", delta: "hello" },
      }),
    ),
  ).toThrow("Invalid transcript");
});

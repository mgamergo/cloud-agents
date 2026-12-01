import { FinalizeError } from "./finalize-errors.ts";

export const MAX_PATCH_BYTES = 5 * 1024 * 1024;
export const MAX_BINARY_FILES = 5;

const CREDENTIALS = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|secret)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/i,
];

export function checkPatch(patch: string): void {
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
    throw new FinalizeError("diff_too_large", "Patch exceeds 5 MiB");
  }
  // The compressed patch size does not bound the memory Git allocates for a binary hunk. Git parses the
  // size with strtoul, which also accepts forms like "+N" or trailing text, so anything but digits is refused.
  for (const match of patch.matchAll(/^(?:literal|delta) (.*)$/gm)) {
    const size = match[1] ?? "";
    if (!/^\d+$/.test(size)) {
      throw new FinalizeError("policy_binary_limit", "A binary patch hunk has a malformed size");
    }
    if (Number(size) > MAX_PATCH_BYTES) {
      throw new FinalizeError("policy_binary_limit", "A binary patch hunk exceeds 5 MiB");
    }
  }
}

/** Rejects pull request text (task prompt, agent summary) that carries a possible credential. */
export function checkPullRequestText(text: string): void {
  if (CREDENTIALS.some((pattern) => pattern.test(text))) {
    throw new FinalizeError("policy_secret_detected", "Pull request text contains a possible credential");
  }
}

export function checkStaged(paths: string[], binaryFiles: number, textDiff: string): void {
  for (const path of paths) {
    const parts = path.toLowerCase().split("/");
    if (CREDENTIALS.some((pattern) => pattern.test(path))) {
      throw new FinalizeError("policy_secret_detected", "Patch path contains a possible credential");
    }
    if (parts[0] === ".github" && ["workflows", "actions"].includes(parts[1] ?? "")) {
      throw new FinalizeError("policy_workflow_change", "Patch changes GitHub workflows or actions");
    }
    if (parts.some((part) => part === "codeowners")) {
      throw new FinalizeError("policy_codeowners_change", "Patch changes CODEOWNERS");
    }
    if (parts.some((part) => part === ".gitmodules")) {
      throw new FinalizeError("policy_gitmodules_change", "Patch changes .gitmodules");
    }
    if (
      parts.some((part) => /^branch[-_]?protection(?:s|[-_.]|$)/.test(part)) ||
      (parts[0] === ".github" && /^(?:settings\.ya?ml|rulesets)$/.test(parts[1] ?? ""))
    ) {
      throw new FinalizeError("policy_branch_protection_change", "Patch changes a branch-protection file");
    }
  }
  if (binaryFiles > MAX_BINARY_FILES) {
    throw new FinalizeError(
      "policy_binary_limit",
      `Patch changes more than ${MAX_BINARY_FILES} binary files`,
    );
  }
  for (const line of textDiff.split("\n")) {
    if (!line.startsWith("+")) continue;
    if (CREDENTIALS.some((pattern) => pattern.test(line.slice(1)))) {
      throw new FinalizeError("policy_secret_detected", "Patch adds a possible credential");
    }
  }
}

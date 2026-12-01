import type { ErrorCode } from "@ca/contracts";

export class FinalizeError extends Error {
  readonly code: ErrorCode;
  readonly retry: boolean;
  readonly httpStatus: number | undefined;

  constructor(code: ErrorCode, message: string, retry = false, httpStatus?: number) {
    super(message);
    this.code = code;
    this.retry = retry;
    this.httpStatus = httpStatus;
  }
}

export function githubError(status: number, rateLimited = false, duplicatePull = false): FinalizeError {
  const retry =
    duplicatePull ||
    status >= 500 ||
    [408, 409, 425, 429].includes(status) ||
    (status === 403 && rateLimited);
  const code = retry
    ? "github_unavailable"
    : [401, 403, 404].includes(status)
      ? "github_access_denied"
      : "github_rejected";
  return new FinalizeError(code, `GitHub returned HTTP ${status}`, retry, status);
}

export function gitRemoteError(operation: string, stderr: string): FinalizeError {
  const status = /(?:HTTP|returned error:) (\d{3})\b/i.exec(stderr)?.[1];
  if (status) return githubError(Number(status), Number(status) === 403 && /rate limit/i.test(stderr));
  if (/Authentication failed|Repository not found|Permission denied|could not read Username/i.test(stderr)) {
    return new FinalizeError("github_access_denied", `GitHub denied git ${operation}`);
  }
  if (/\[remote rejected\]|couldn't find remote ref/i.test(stderr)) {
    return new FinalizeError("github_rejected", `GitHub rejected git ${operation}`);
  }
  return new FinalizeError("github_unavailable", `git ${operation} did not complete`, true);
}

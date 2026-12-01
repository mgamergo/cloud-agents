import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { z } from "zod";
import { FinalizeError, githubError } from "./finalize-errors.ts";

const Token = z.object({ token: z.string().regex(/^[A-Za-z0-9_.-]+$/) });
const Pull = z.object({ html_url: z.url() });
export const MOCK_APP_CREDENTIAL = "cloud-agents-local-mock-app";

type Draft = { head: string; base: string; title: string; body: string };
type GithubConfig = { apiUrl: string; gitUrl: string; credential: () => string };

function appJwt(appId: string, key: KeyObject): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  })}`;
  return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url")}`;
}

export function appCredential(appId: string, pem: string): () => string {
  try {
    const key = createPrivateKey(pem.replaceAll("\\n", "\n"));
    if (key.asymmetricKeyType !== "rsa") throw new Error();
    return () => appJwt(appId, key);
  } catch {
    throw new Error("GITHUB_APP_PRIVATE_KEY must be an RSA private key");
  }
}

export function repoParts(repo: string): [string, string] {
  const [, owner, name] = /^([\w.-]+)\/([\w.-]+)$/.exec(repo) ?? [];
  if (!owner || !name || [owner, name].some((part) => part === "." || part === "..")) {
    throw new FinalizeError("finalize_failed", "Invalid repository name");
  }
  return [owner, name];
}

export class Github {
  private readonly config: GithubConfig;

  constructor(config: GithubConfig) {
    this.config = config;
  }

  async token(installation: string, repo: string): Promise<string> {
    if (!/^[1-9]\d*$/.test(installation)) {
      throw new FinalizeError("github_access_denied", "Invalid installation ID");
    }
    const [, name] = repoParts(repo);
    let credential: string;
    try {
      credential = this.config.credential();
    } catch {
      throw new FinalizeError("github_access_denied", "Could not sign GitHub App credentials");
    }
    const { token } = await this.request(
      `/app/installations/${installation}/access_tokens`,
      credential,
      Token,
      { repositories: [name], permissions: { contents: "write", pull_requests: "write" } },
    );
    return token;
  }

  remote(repo: string): string {
    const parts = repoParts(repo);
    return `${this.config.gitUrl}/${parts.join("/")}.git`;
  }

  async find(
    repo: string,
    token: string,
    { head, base }: Pick<Draft, "head" | "base">,
  ): Promise<string | null> {
    const [owner, name] = repoParts(repo);
    const query = new URLSearchParams({ head: `${owner}:${head}`, base, state: "all" });
    const pulls = await this.request(`/repos/${owner}/${name}/pulls?${query}`, token, z.array(Pull));
    return pulls[0]?.html_url ?? null;
  }

  async create(repo: string, token: string, draft: Draft): Promise<string> {
    const [owner, name] = repoParts(repo);
    try {
      return (await this.request(`/repos/${owner}/${name}/pulls`, token, Pull, { ...draft, draft: true }))
        .html_url;
    } catch (err) {
      if (!(err instanceof FinalizeError && err.httpStatus === 422)) throw err;
      const existing = await this.find(repo, token, draft);
      if (existing) return existing;
      throw err;
    }
  }

  private async request<S extends z.ZodType>(
    path: string,
    credential: string,
    schema: S,
    body?: object,
  ): Promise<z.infer<S>> {
    const url = this.config.apiUrl + path;
    let response: Response;
    try {
      response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${credential}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "cloud-agents",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new FinalizeError("github_unavailable", "GitHub request did not complete", true);
    }
    if (!response.ok) {
      const details = [403, 422].includes(response.status) ? await response.text().catch(() => "") : "";
      const limited =
        /rate limit|abuse detection/i.test(details) ||
        response.headers.has("retry-after") ||
        response.headers.get("x-ratelimit-remaining") === "0";
      const duplicatePull = response.status === 422 && /pull request already exists/i.test(details);
      await response.body?.cancel().catch(() => {});
      throw githubError(response.status, limited, duplicatePull);
    }
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) {
      throw new FinalizeError("github_unavailable", "GitHub returned an invalid response", true);
    }
    return parsed.data;
  }
}

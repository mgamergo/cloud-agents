import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);

export const MOCK_APP_CREDENTIAL = "cloud-agents-local-mock-app";

const TokenRequest = z.strictObject({
  repositories: z.tuple([
    z
      .string()
      .regex(/^[\w.-]+$/)
      .refine((name) => name !== "." && name !== ".."),
  ]),
  permissions: z.strictObject({ contents: z.literal("write"), pull_requests: z.literal("write") }),
});
const NewPull = z.strictObject({
  head: z.string().regex(/^agent\/[\w-]+$/),
  base: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  draft: z.literal(true),
});
const Pull = NewPull.extend({
  number: z.number(),
  html_url: z.url(),
  state: z.literal("open"),
  head: z.object({ ref: z.string() }),
  base: z.object({ ref: z.string() }),
});

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 128 * 1024) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return undefined;
  }
}

function equalSecret(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function githubRest(reposDir: string, appCredential: string) {
  const Grant = z.object({ repo: z.string(), expires: z.number().int() });
  const signature = (payload: string) =>
    createHmac("sha256", appCredential).update(payload).digest("base64url");
  function authorized(header: string | undefined, repo: string, basic = false): boolean {
    let token: string | undefined;
    if (basic && header?.startsWith("Basic ")) {
      const credentials = Buffer.from(header.slice(6), "base64").toString();
      if (credentials.startsWith("x-access-token:")) token = credentials.slice(15);
    } else if (!basic && header?.startsWith("Bearer ")) {
      token = header.slice(7);
    }
    const [payload, mac, extra] = token?.split(".") ?? [];
    if (!payload || !mac || extra !== undefined || !equalSecret(mac, signature(payload))) return false;
    try {
      const grant = Grant.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
      return grant.expires > Date.now() && grant.repo === repo;
    } catch {
      return false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method === "POST" && url.pathname === "/app/installations/1/access_tokens") {
      if (!equalSecret(req.headers.authorization, `Bearer ${appCredential}`)) {
        return respond(res, 401, { message: "Bad credentials" });
      }
      const body = TokenRequest.safeParse(await readBody(req));
      if (!body.success) return respond(res, 422, { message: "Invalid token scope" });
      const repo = `acme/${body.data.repositories[0]}`;
      const bare = await stat(join(reposDir, `${repo}.git`)).catch(() => null);
      if (!bare?.isDirectory()) return respond(res, 404, { message: "Repository not installed" });
      const expires = Date.now() + 3600_000;
      const payload = Buffer.from(JSON.stringify({ repo, expires })).toString("base64url");
      const token = `${payload}.${signature(payload)}`;
      return respond(res, 201, { token, expires_at: new Date(expires).toISOString() });
    }

    const [, owner, repo] = /^\/repos\/([\w.-]+)\/([\w.-]+)\/pulls$/.exec(url.pathname) ?? [];
    if (!owner || !repo || [owner, repo].some((part) => part === "." || part === "..")) {
      return respond(res, 404, { message: "Not found" });
    }
    if (!authorized(req.headers.authorization, `${owner}/${repo}`)) {
      return respond(res, 403, { message: "Repository token required" });
    }
    const bare = join(reposDir, owner, `${repo}.git`);
    const pullsDir = join(bare, "mock-pulls");
    await mkdir(pullsDir, { recursive: true });
    if (req.method === "GET") {
      const pulls = await Promise.all(
        (await readdir(pullsDir))
          .filter((name) => name.endsWith(".json"))
          .map(async (name) => Pull.parse(JSON.parse(await readFile(join(pullsDir, name), "utf8")))),
      );
      const head = url.searchParams.get("head");
      const base = url.searchParams.get("base");
      const state = url.searchParams.get("state");
      return respond(
        res,
        200,
        pulls.filter(
          (pr) =>
            (!head || head === `${owner}:${pr.head.ref}`) &&
            (!base || base === pr.base.ref) &&
            (!state || state === "all" || state === pr.state),
        ),
      );
    }
    if (req.method !== "POST") return respond(res, 405, { message: "Method not allowed" });
    const input = NewPull.safeParse(await readBody(req));
    if (!input.success) return respond(res, 422, { message: "Invalid draft pull request" });
    const { head, base } = input.data;
    // receive-pack publishes the ref before the finalizer asks for a PR.
    try {
      await exec("git", ["--git-dir", bare, "show-ref", "--verify", "--quiet", `refs/heads/${head}`]);
    } catch {
      return respond(res, 422, { message: "Head branch has not been pushed" });
    }

    const key = createHash("sha256")
      .update(JSON.stringify([head, base]))
      .digest("hex");
    const number = Number.parseInt(key.slice(0, 12), 16);
    const pr = {
      ...input.data,
      number,
      html_url: `${url.origin}/${owner}/${repo}/pull/${number}`,
      state: "open",
      head: { ref: head },
      base: { ref: base },
    };
    const temp = join(pullsDir, `.${randomBytes(16).toString("hex")}`);
    try {
      await writeFile(temp, JSON.stringify(pr), { flag: "wx" });
      // Publish complete JSON atomically. A competing POST can only lose with EEXIST.
      await link(temp, join(pullsDir, `${key}.json`));
      respond(res, 201, pr);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
      respond(res, 422, { message: "A pull request already exists" });
    } finally {
      await rm(temp, { force: true });
    }
  }

  return { authorized, handle };
}

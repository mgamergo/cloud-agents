import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type { RunSpec } from "@ca/contracts";
import { type MockRequest, readJson, serveMock } from "@ca/mock-model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { anthropicModelCall } from "./agent.ts";
import { LocalLink } from "./local-link.ts";
import { executeRun } from "./run.ts";

const exec = promisify(execFile);
const FIXTURE = path.resolve(import.meta.dirname, "../../../fixtures/sample-repo");

let server: Server;
let baseURL: string;
let repo: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    await serveMock((await readJson(req)) as MockRequest, res);
  });
  await new Promise<void>((r) => server.listen(0, r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // A bare repository built from the fixture, with one commit on main.
  const work = await mkdtemp(path.join(tmpdir(), "ca-fixture-"));
  await cp(FIXTURE, work, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd });
  await git(work, "init", "-q", "-b", "main");
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", "init");
  repo = path.join(await mkdtemp(path.join(tmpdir(), "ca-bare-")), "sample-repo.git");
  await git(work, "clone", "-q", "--bare", work, repo);
});
afterAll(() => {
  server.close();
});

async function run(prompt: string, LinkClass = LocalLink) {
  const spec: RunSpec = {
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    attempt: 1,
    repo: "acme/sample-repo",
    baseBranch: "main",
    prompt,
    maxTurns: 10,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const out = await mkdtemp(path.join(tmpdir(), "ca-out-"));
  const lines: string[] = [];
  const link = new LinkClass(spec, out, (l) => lines.push(l));
  const outcome = await executeRun({
    runId: spec.runId,
    link,
    callModel: anthropicModelCall(new Anthropic({ baseURL, apiKey: "x", maxRetries: 0 })),
    workspace: await mkdtemp(path.join(tmpdir(), "ca-ws-")),
    gitUrl: () => repo,
    toolOutputDir: path.join(out, "tool-output"),
    commandTimeoutMs: 30_000,
  });
  return { outcome, link, out };
}

describe("executeRun against the mock model", () => {
  // BashSession needs a POSIX bash; on Windows "bash" may resolve to WSL. CI runs these on Linux.
  it.skipIf(process.platform === "win32")(
    "fixes the seeded bug and reports done with the diff and a complete transcript",
    async () => {
      const { outcome, link, out } = await run("Fix the failing test");
      expect(outcome).toEqual({ kind: "done" });
      const done = link.finished[0];
      expect(done).toMatchObject({
        type: "done",
        changedFiles: ["src/math.js"],
        baseSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      });
      expect(await readFile(path.join(out, "diff.patch"), "utf8")).toContain("+  return a + b;");

      const transcript = (await readFile(path.join(out, "transcript.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(transcript.at(-1)).toMatchObject({ type: "done" });
      expect(transcript.every((e) => e.ephemeral === false)).toBe(true);
      expect(transcript.at(-1).seq).toBe(done?.lastSeq);
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "reports an empty diff as a valid result",
    async () => {
      const { outcome, link } = await run("[mock:noop] look around");
      expect(outcome).toEqual({ kind: "done" });
      expect(link.finished[0]).toMatchObject({ type: "done", diffKey: null, changedFiles: [] });
    },
    60_000,
  );

  it("reports a refusal as a non-retryable failure", async () => {
    const { outcome, link } = await run("[mock:refuse]");
    expect(outcome).toEqual({ kind: "failed", code: "refused" });
    expect(link.finished[0]).toMatchObject({ type: "fail", code: "refused" });
  }, 60_000);

  it.each(["diff", "transcript"] as const)(
    "reports a failed %s upload",
    async (failKind) => {
      class FailingUploadLink extends LocalLink {
        override async upload(kind: "diff" | "transcript", body: string): Promise<string> {
          if (kind === failKind) throw new Error("upload rejected");
          return super.upload(kind, body);
        }
      }

      const { outcome, link } = await run("[mock:workflow]", FailingUploadLink);
      expect(outcome).toEqual({ kind: "failed", code: "artifact_upload_failed" });
      expect(link.finished[0]).toMatchObject({
        type: "fail",
        code: "artifact_upload_failed",
        message: "upload rejected",
      });
    },
    60_000,
  );

  it("reports a clone failure", async () => {
    const spec = { gitUrl: () => path.join(tmpdir(), "does-not-exist.git") };
    const out = await mkdtemp(path.join(tmpdir(), "ca-out-"));
    const link = new LocalLink(
      {
        runId: crypto.randomUUID(),
        taskId: crypto.randomUUID(),
        attempt: 1,
        repo: "x/y",
        baseBranch: "main",
        prompt: "p",
        maxTurns: 1,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      },
      out,
      () => {},
    );
    const outcome = await executeRun({
      runId: crypto.randomUUID(),
      link,
      callModel: async () => {
        throw new Error("unreachable");
      },
      workspace: await mkdtemp(path.join(tmpdir(), "ca-ws-")),
      toolOutputDir: out,
      commandTimeoutMs: 1000,
      ...spec,
    });
    expect(outcome).toEqual({ kind: "failed", code: "clone_failed" });
  });
});

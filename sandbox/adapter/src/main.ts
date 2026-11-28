import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicModelCall } from "./agent.ts";
import { LocalLink } from "./local-link.ts";
import { executeRun } from "./run.ts";

/**
 * Sandbox entry point.
 *
 * Local mode (no gateway, events printed as JSON lines):
 *   node sandbox/adapter/src/main.ts --local --repo <path-or-url> --prompt "fix the failing test"
 * with LLM_BASE_URL pointing at the mock model (packages/mock-model) or at the credential proxy.
 */
const { values } = parseArgs({
  options: {
    local: { type: "boolean", default: false },
    repo: { type: "string" },
    branch: { type: "string", default: "main" },
    prompt: { type: "string" },
    "max-turns": { type: "string", default: "30" },
    out: { type: "string" },
  },
});

if (!values.local) {
  console.error("gateway mode is added in phase 2; use --local");
  process.exit(2);
}
if (!values.repo || !values.prompt) {
  console.error("--repo and --prompt are required with --local");
  process.exit(2);
}

const runId = crypto.randomUUID();
const workspace = await mkdtemp(path.join(tmpdir(), "ca-ws-"));
const outDir = values.out ?? (await mkdtemp(path.join(tmpdir(), "ca-out-")));
const repo =
  /^[a-z][a-z0-9+.-]*:\/\//i.test(values.repo) || /^[^/\\]+@[^:]+:/.test(values.repo)
    ? values.repo
    : path.resolve(values.repo);
const link = new LocalLink(
  {
    runId,
    taskId: crypto.randomUUID(),
    attempt: 1,
    repo: path.basename(repo).replace(/\.git$/, ""),
    baseBranch: values.branch,
    prompt: values.prompt,
    maxTurns: Number(values["max-turns"]),
    deadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  },
  outDir,
);
process.on("SIGINT", () => link.cancel());

const client = new Anthropic({
  baseURL: process.env.LLM_BASE_URL ?? "http://localhost:8787",
  apiKey: process.env.RUN_TOKEN ?? "local",
  maxRetries: 4,
});
const outcome = await executeRun({
  runId,
  link,
  callModel: anthropicModelCall(client),
  workspace,
  gitUrl: () => repo,
  toolOutputDir: path.join(outDir, "tool-output"),
  commandTimeoutMs: 10 * 60_000,
  log: (m) => console.error(m),
});
console.error(`outcome: ${JSON.stringify(outcome)}; workspace ${workspace}; artifacts ${outDir}`);
process.exitCode = outcome.kind === "done" ? 0 : 1;

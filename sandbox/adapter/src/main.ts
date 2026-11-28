import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { anthropicModelCall } from "./agent.ts";
import { GatewayLink } from "./gateway-link.ts";
import { LocalLink } from "./local-link.ts";
import { ADAPTER_VERSION, executeRun } from "./run.ts";

/**
 * Sandbox entry point. By default, connects to the run gateway and uses the credential proxy.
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

if (values.local) {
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
} else {
  let link: GatewayLink | undefined;
  try {
    const parsed = z
      .object({
        RUN_ID: z.uuid(),
        RUN_TOKEN: z.string().min(1),
        // Authorization carries the run token. Use ws:// and http:// only on the platform's private
        // sandbox network (Docker's internal network locally). Elsewhere use wss:// and https://.
        GATEWAY_URL: z.string().regex(/^wss?:\/\//),
        LLM_BASE_URL: z.url(),
        GIT_BASE_URL: z.url(),
        WORKSPACE: z.string().default("/workspace"),
        TOOL_OUTPUT_DIR: z.string().default("/tmp/tool-output"),
        COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
      })
      .safeParse(process.env);
    if (!parsed.success) {
      console.error(parsed.error.issues);
      process.exitCode = 2;
    } else {
      const env = parsed.data;
      link = new GatewayLink({
        url: env.GATEWAY_URL,
        runId: env.RUN_ID,
        token: env.RUN_TOKEN,
        adapterVersion: ADAPTER_VERSION,
        log: (m) => console.error(m),
      });
      process.on("SIGTERM", () => {
        link?.shutdown("received SIGTERM");
        setTimeout(() => process.exit(143), 10_000).unref();
      });
      const client = new Anthropic({ baseURL: env.LLM_BASE_URL, apiKey: env.RUN_TOKEN, maxRetries: 4 });
      const outcome = await executeRun({
        runId: env.RUN_ID,
        link,
        callModel: anthropicModelCall(client),
        workspace: env.WORKSPACE,
        gitUrl: (repo) => `${env.GIT_BASE_URL.replace(/\/$/, "")}/${repo}.git`,
        gitToken: env.RUN_TOKEN,
        toolOutputDir: env.TOOL_OUTPUT_DIR,
        commandTimeoutMs: env.COMMAND_TIMEOUT_MS,
        log: (m) => console.error(m),
      });
      link.close();
      console.error(`outcome: ${JSON.stringify(outcome)}`);
      process.exitCode = outcome.kind === "done" ? 0 : 1;
    }
  } catch (err) {
    console.error(err);
    link?.close();
    process.exitCode = 1;
  }
}

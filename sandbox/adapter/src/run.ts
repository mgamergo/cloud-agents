import { DEFAULT_AGENT_MODEL, type ErrorCode, isRetryable } from "@ca/contracts";
import { AgentError, CancelledError, type ModelCall, runAgent } from "./agent.ts";
import { Emitter } from "./emitter.ts";
import type { Link } from "./link.ts";
import { BashSession } from "./tools/bash.ts";
import { cloneRepo, computeDiff, WorkspaceError } from "./workspace.ts";

export const ADAPTER_VERSION = "0.1.0";

export type RunOptions = {
  runId: string;
  link: Link;
  callModel: ModelCall;
  /** Defaults to the platform default; production passes the orchestrator's configured value. */
  agentModel?: string;
  workspace: string;
  /** Where to clone from: the proxy's /git endpoint, or a local path in --local mode. */
  gitUrl: (repo: string) => string;
  gitToken?: string;
  toolOutputDir: string;
  commandTimeoutMs: number;
  log?: (msg: string) => void;
};

export type RunOutcome = { kind: "done" } | { kind: "failed"; code: ErrorCode } | { kind: "cancelled" };

/** Environment variables a credential could hide in. Not a security boundary (the agent runs as the same
 * user and could read /proc), just a way to keep the run token out of `env` output and build logs. */
const SECRETISH = /TOKEN|SECRET|KEY|PASSWORD|GATEWAY_URL|LLM_BASE_URL|GIT_BASE_URL/i;

/**
 * The whole life of a run inside the sandbox: connect, clone, run the agent, produce the diff, upload the
 * artifacts, and report done or fail. Every exit path reports something, so the platform never has to
 * guess from a silent exit.
 */
export async function executeRun(opts: RunOptions): Promise<RunOutcome> {
  const { link } = opts;
  const transcript: string[] = [];
  const emitter = new Emitter({
    runId: opts.runId,
    send: (m) => link.send(m),
    record: (e) => transcript.push(JSON.stringify(e)),
  });
  const spec = await link.start({ onAck: (n) => emitter.ack(n), onResume: (n) => emitter.resume(n) });

  const msLeft = Math.max(1_000, new Date(spec.deadlineAt).getTime() - Date.now());
  const deadline = AbortSignal.timeout(msLeft);
  const signal = AbortSignal.any([link.cancelled, deadline]);

  const fail = async (code: ErrorCode, message: string): Promise<RunOutcome> => {
    emitter.emit({
      type: "error",
      ephemeral: false,
      payload: { code, message, retryable: isRetryable(code) },
    });
    await emitter.drain(30_000);
    await link.finish({ type: "fail", code, message, lastSeq: emitter.lastSeq });
    return { kind: "failed", code };
  };

  const cancelled = async (): Promise<RunOutcome> => {
    // Cancel discards the work; report it so the transcript ends cleanly.
    emitter.emit({
      type: "error",
      ephemeral: false,
      payload: { code: "cancelled", message: "cancelled", retryable: false },
    });
    await emitter.drain(5_000);
    return { kind: "cancelled" };
  };

  emitter.emit({
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: `cloning ${spec.repo}@${spec.baseBranch}` },
  });
  let baseSha: string;
  try {
    ({ baseSha } = await cloneRepo({
      url: opts.gitUrl(spec.repo),
      branch: spec.baseBranch,
      dir: opts.workspace,
      signal,
      ...(opts.gitToken ? { token: opts.gitToken } : {}),
    }));
  } catch (err) {
    if (deadline.aborted) return fail("deadline_exceeded", "the run passed its deadline");
    if (link.cancelled.aborted) return cancelled();
    const code = err instanceof WorkspaceError && err.retryable ? "clone_unavailable" : "clone_failed";
    return fail(code, err instanceof Error ? err.message : String(err));
  }
  emitter.emit({
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: `checked out ${baseSha}` },
  });

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRETISH.test(k)));
  const bash = new BashSession(opts.workspace, { ...env, GIT_TERMINAL_PROMPT: "0", PAGER: "cat" });
  let summary: string;
  try {
    ({ summary } = await runAgent(spec, {
      callModel: opts.callModel,
      model: spec.model ?? opts.agentModel ?? DEFAULT_AGENT_MODEL,
      tools: {
        root: opts.workspace,
        bash,
        outputDir: opts.toolOutputDir,
        commandTimeoutMs: opts.commandTimeoutMs,
      },
      emit: emitter.emit,
      backpressure: (s) => emitter.backpressure(s),
      signal,
    }));
  } catch (err) {
    if (err instanceof CancelledError) {
      if (deadline.aborted) return fail("deadline_exceeded", "the run passed its deadline");
      return cancelled();
    }
    if (err instanceof AgentError) return fail(err.code, err.message);
    return fail("agent_error", (err as Error).message);
  } finally {
    bash.kill();
  }

  let diff: Awaited<ReturnType<typeof computeDiff>>;
  try {
    diff = await computeDiff(opts.workspace, baseSha, signal);
  } catch (err) {
    if (deadline.aborted) return fail("deadline_exceeded", "the run passed its deadline");
    if (link.cancelled.aborted) return cancelled();
    return fail(
      err instanceof WorkspaceError && /larger/.test(err.message) ? "diff_too_large" : "agent_error",
      (err as Error).message,
    );
  }
  const changedFiles = diff?.changedFiles ?? [];
  emitter.emit({ type: "done", ephemeral: false, payload: { summary, changedFiles } });

  // Every event must be stored before the transcript is cut, so the transcript is complete.
  if (!(await emitter.drain(60_000)))
    opts.log?.("some events were not acknowledged; the transcript upload still has them");
  let diffKey: string | null;
  let transcriptKey: string;
  try {
    diffKey = diff ? await link.upload("diff", diff.patch) : null;
    transcriptKey = await link.upload("transcript", `${transcript.join("\n")}\n`);
  } catch (err) {
    return fail("artifact_upload_failed", err instanceof Error ? err.message : String(err));
  }
  await link.finish({
    type: "done",
    summary,
    changedFiles,
    baseSha,
    diffKey,
    transcriptKey,
    lastSeq: emitter.lastSeq,
  });
  return { kind: "done" };
}

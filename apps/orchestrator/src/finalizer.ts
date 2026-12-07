import { costUsd, DEFAULT_AGENT_MODEL, modelCatalogEntry, objectKeys } from "@ca/contracts";
import {
  failRun,
  hasDevRepoAccess,
  hasRepoGrant,
  loadRunWithSpec,
  type Pool,
  type RunWithSpec,
  stillLeased,
  transition,
} from "@ca/db";
import type { BlobStore, Logger } from "@ca/server-kit";
import { createMetricsRegistry, withSpan } from "@ca/server-kit";
import { FinalizeError } from "./finalize-errors.ts";
import { resultBranch, withResultCommit } from "./finalize-git.ts";
import type { Github } from "./github.ts";
import { createOrchestratorMetrics, type OrchestratorMetrics } from "./metrics.ts";
import { checkPatch, checkPullRequestText } from "./policy.ts";
import { derivePullRequestTitle } from "./pr-title.ts";
import { parseTranscript, reconcileTranscript } from "./transcript.ts";

type Deps = {
  pool: Pool;
  blobs: BlobStore;
  github: Github;
  log: Logger;
  webUrl: string;
  enableDevLogin?: boolean;
  defaultModel?: string;
  metrics?: OrchestratorMetrics;
};
type Outcome = "finished" | "retry" | "lost";

class LostLease extends Error {}

export class Finalizer {
  private readonly deps: Deps;
  private readonly metrics: OrchestratorMetrics;

  constructor(deps: Deps) {
    this.deps = deps;
    this.metrics = deps.metrics ?? createOrchestratorMetrics(createMetricsRegistry("orchestrator"));
  }

  async attempt(
    runId: string,
    workerId: string,
    canAct: () => boolean,
    finalizingMinutes = 5,
  ): Promise<Outcome> {
    const loaded = await loadRunWithSpec(this.deps.pool, runId);
    if (loaded?.run.status !== "FINALIZING" || loaded.run.workerId !== workerId) return "lost";
    const { run, spec } = loaded;
    return withSpan(
      "orchestrator",
      "orchestrator.finalize",
      { parentTraceParent: run.traceParent, attributes: { "ca.run_id": runId, "ca.repo": spec.repo } },
      () => this.finalize(loaded, runId, workerId, canAct, finalizingMinutes),
    );
  }

  private async finalize(
    loaded: RunWithSpec,
    runId: string,
    workerId: string,
    canAct: () => boolean,
    finalizingMinutes: number,
  ): Promise<Outcome> {
    const started = Date.now();
    const { pool, blobs, github, log, webUrl } = this.deps;
    const { run, spec, installationId, ownerId } = loaded;
    const canWrite = async () => {
      if (!canAct() || !(await stillLeased(pool, runId, workerId, finalizingMinutes)) || !canAct())
        throw new LostLease();
    };
    const authorizePublication = async () => {
      // Check the lease after the grant read so it remains the last fence before external writes.
      const allowed =
        hasDevRepoAccess(ownerId, this.deps.enableDevLogin === true) ||
        (await hasRepoGrant(pool, { ownerId, repo: spec.repo, installationId }));
      await canWrite();
      if (!allowed)
        throw new FinalizeError("repo_grant_revoked", "The task owner no longer has a repository grant");
    };
    const success = async (result: { resultBranch: string; prUrl: string } | null): Promise<Outcome> => {
      await canWrite();
      const updated = await transition(pool, {
        runId,
        workerId,
        requireLiveLease: true,
        withinFinalizingMinutes: finalizingMinutes,
        from: ["FINALIZING"],
        to: "SUCCEEDED",
        ...(result ? { set: result } : {}),
      });
      if (!updated) return "lost";
      this.metrics.terminal("SUCCEEDED", null);
      this.metrics.observePhase("finalize", (Date.now() - started) / 1000);
      log.info(
        { runId, prUrl: result?.prUrl ?? null, durationMs: Date.now() - started },
        "orchestrator finalized run",
      );
      return "finished";
    };

    try {
      await authorizePublication();
      if (
        run.transcriptObjectKey !== objectKeys.transcript(runId) ||
        (run.diffObjectKey !== null && run.diffObjectKey !== objectKeys.diff(runId))
      ) {
        throw new FinalizeError("finalize_failed", "Invalid result artifact keys");
      }
      const patch = await withSpan("orchestrator", "finalizer.artifacts", {}, async () => {
        const [transcript, diff] = await Promise.all([
          blobs.get(objectKeys.transcript(runId)),
          run.diffObjectKey ? blobs.get(run.diffObjectKey) : "",
        ]).catch(() => {
          throw new FinalizeError("artifact_upload_failed", "Result storage is unavailable", true);
        });
        if (transcript === null || diff === null) {
          throw new FinalizeError("finalize_failed", "Missing result artifact");
        }
        const events = parseTranscript(runId, transcript);
        await canWrite();
        await reconcileTranscript(pool, runId, workerId, events);
        return diff;
      });
      if (patch.length === 0) return await success(null);

      const prUrl = await withSpan("orchestrator", "finalizer.publish", {}, async () => {
        checkPatch(patch);
        if (!run.baseSha) throw new FinalizeError("finalize_failed", "The result has no base commit");
        await authorizePublication();
        const token = await github.token(installationId, spec.repo);
        const head = resultBranch(runId);
        const base = spec.baseBranch;
        return withResultCommit(
          {
            base,
            baseSha: run.baseSha,
            patch,
            runId,
            createdAt: run.createdAt,
            remote: github.remote(spec.repo),
            token,
          },
          async ({ paths, push }) => {
            const summary = run.summary?.trim() || "The agent didn't write a summary.";
            const files = paths
              .map((path) => JSON.stringify(path))
              .join("\n")
              .slice(0, 15_000);
            const modelId = run.model ?? this.deps.defaultModel ?? DEFAULT_AGENT_MODEL;
            const modelLabel = modelCatalogEntry(modelId)?.label ?? modelId;
            // Runs of one task share a prompt, so the model name is what tells their PRs apart.
            const title = `${derivePullRequestTitle(spec.prompt)} (${modelLabel})`;
            const body = [
              "## Task",
              spec.prompt,
              "## Summary",
              summary.slice(0, 15_000),
              "## Model",
              `${modelLabel} (\`${modelId}\`)`,
              "## Changed files",
              files,
              `[Run transcript](${webUrl}/runs/${runId}). Model cost: $${costUsd(run, run.model, this.deps.defaultModel).toFixed(4)}.`,
            ].join("\n\n");
            checkPullRequestText(`${title}\n${body}`);
            // Always reconcile the branch first: an existing PR only counts if its head is still our commit.
            await push(authorizePublication);
            const existing = await github.find(spec.repo, token, { head, base });
            if (existing) return existing;
            await authorizePublication();
            return github.create(spec.repo, token, { head, base, title, body });
          },
        );
      });
      return await success(prUrl ? { prUrl, resultBranch: resultBranch(runId) } : null);
    } catch (err) {
      if (err instanceof LostLease) return "lost";
      if (!(err instanceof FinalizeError)) throw err;
      if (err.retry) {
        this.metrics.finalizeRetry();
        log.warn({ runId, code: err.code }, "finalization will retry");
        return "retry";
      }
      try {
        await canWrite();
      } catch (leaseError) {
        if (leaseError instanceof LostLease) return "lost";
        throw leaseError;
      }
      const { run: failed } = await failRun(pool, {
        runId,
        workerId,
        requireLiveLease: true,
        withinFinalizingMinutes: finalizingMinutes,
        from: ["FINALIZING"],
        code: err.code,
        message: err.message,
      });
      if (failed) {
        this.metrics.terminal("FAILED", err.code);
        this.metrics.observePhase("finalize", (Date.now() - started) / 1000);
        log.warn({ runId, code: err.code }, "orchestrator finalization failed permanently");
      }
      return failed ? "finished" : "lost";
    }
  }
}

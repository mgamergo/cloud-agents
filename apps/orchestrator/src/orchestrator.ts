import { setTimeout as delay } from "node:timers/promises";
import { isTerminal, type RunStatus } from "@ca/contracts";
import type { FailArgs, OverdueReason, Pool, PostgresListener, RunRow } from "@ca/db";
import {
  adoptExpired,
  claimNext,
  failRun,
  failStalled,
  findOverdue,
  getRun,
  releaseLeases,
  renewLeases,
  saveSandboxId,
  stillLeased,
  transition,
} from "@ca/db";
import type { SandboxProvider } from "@ca/sandbox-provider";
import { LABELS } from "@ca/sandbox-provider";
import type { Logger } from "@ca/server-kit";
import { createMetricsRegistry, signRunToken, withSpan } from "@ca/server-kit";
import type { OrchestratorConfig } from "./config.ts";
import { SelfFence } from "./fence.ts";
import type { Finalizer } from "./finalizer.ts";
import { createOrchestratorMetrics, type OrchestratorMetrics, type OrchestratorSnapshot } from "./metrics.ts";
import { listenForRuns } from "./notifications.ts";
import { reapSandboxes, recoveryAction } from "./recovery.ts";

/** Dependencies for one orchestrator replica. */
export type OrchestratorDeps = {
  pool: Pool;
  databaseUrl: string;
  provider: SandboxProvider;
  log: Logger;
  config: OrchestratorConfig;
  finalizer?: Finalizer;
  metrics?: OrchestratorMetrics;
  now?: () => number;
};

type Owned = {
  sandboxId: string | null;
  status: RunStatus;
  destroyed: boolean;
  recovering?: boolean;
  retry?: { delayMs: number; at: number };
};

/**
 * Claims runs, provisions sandboxes, renews leases, and reacts to run state changes.
 * Only a worker with ownership confirmed by Postgres and a healthy fence can create or destroy a sandbox.
 * The reaper handles sandboxes left behind when either check fails.
 */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly metrics: OrchestratorMetrics;
  private readonly owned = new Map<string, Owned>();
  private readonly fence: SelfFence;
  private readonly listener: PostgresListener;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly reconciling = new Map<string, Promise<void>>();
  private readonly provisioning = new Set<string>();
  private readonly timers: NodeJS.Timeout[] = [];
  private claiming?: Promise<number>;
  private stopping = false;
  private handingOff = false;
  private activeFinalizers = 0;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.metrics =
      deps.metrics ??
      createOrchestratorMetrics(createMetricsRegistry("orchestrator"), () => this.metricsSnapshot());
    this.fence = new SelfFence(deps.config.selfFenceMs, deps.now);
    this.listener = listenForRuns(
      deps.databaseUrl,
      deps.log,
      ({ channel, runId }) => {
        if (channel === "run_queued") void this.claimOnce();
        else if (this.owned.has(runId)) void this.reconcile(runId);
      },
      () => {
        for (const id of this.ownedRunIds) void this.reconcile(id);
        void this.claimOnce();
      },
    );
  }

  /** Returns a snapshot of the replica's tracked runs. */
  get ownedRunIds(): string[] {
    return [...this.owned.keys()];
  }

  /** Whether the Postgres notification listener is live; a readiness signal. */
  get isListenerSubscribed(): boolean {
    return this.listener.isSubscribed;
  }

  /** Whether the self-fence still lets this replica act on leases; a readiness signal. */
  get isFenceOpen(): boolean {
    return this.fence.canAct();
  }

  /** Low-cardinality operational state sampled when Prometheus scrapes. */
  metricsSnapshot(): OrchestratorSnapshot {
    const ownedByStatus: Record<string, number> = {};
    let sandboxSlotsUsed = 0;
    for (const { status } of this.owned.values()) {
      ownedByStatus[status] = (ownedByStatus[status] ?? 0) + 1;
      if (status !== "FINALIZING") sandboxSlotsUsed++;
    }
    return {
      ownedByStatus,
      sandboxSlotsUsed,
      activeFinalizers: this.activeFinalizers,
      fenceOpen: this.fence.canAct(),
    };
  }

  /** Subscribes to run notifications, starts the polling loops, and claims available work. */
  async start(): Promise<void> {
    await this.listener.start();
    if (this.stopping) return;
    const { claimPollMs, heartbeatMs, watchdogMs, reapMs } = this.deps.config;
    this.schedule(claimPollMs, "claim", () => this.claimOnce());
    this.schedule(heartbeatMs, "heartbeat", () => this.heartbeatOnce());
    this.schedule(watchdogMs, "watchdog", () => this.watchdogOnce());
    this.schedule(reapMs, "reaper", () => this.reapOnce());
    await this.claimOnce();
  }

  /** Drains queued work and expires this replica's leases so other replicas can adopt its runs. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    const timer = new AbortController();
    try {
      await Promise.race([
        this.listener
          .stop()
          .catch((err: unknown) => {
            this.deps.log.warn({ err }, "orchestrator listener did not close");
          })
          .then(async () => {
            await this.claiming;
            await this.idle();
          }),
        delay(10_000, undefined, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
      this.handingOff = true;
    }
    const { pool, log, config } = this.deps;
    const released = await releaseLeases(pool, config.workerId, this.ownedRunIds);
    log.info({ released }, "orchestrator released leases");
  }

  /** Claims and starts provisioning until the replica is at capacity or the queue is empty. */
  async claimOnce(): Promise<number> {
    if (this.stopping || !this.canAct() || this.claiming) return 0;
    this.claiming = this.claimRuns();
    try {
      return await this.claiming;
    } finally {
      this.claiming = undefined;
    }
  }

  private canAct(): boolean {
    return !this.handingOff && this.fence.canAct();
  }

  private async claimRuns(): Promise<number> {
    const { pool, log, config } = this.deps;
    let claimed = 0;
    try {
      for (let i = 0; i < 20 && !this.stopping && this.canAct(); i++) {
        const sandboxSlotsUsed = [...this.owned.values()].filter(
          ({ status }) => status !== "FINALIZING",
        ).length;
        const hasSlot = sandboxSlotsUsed < config.maxConcurrent;
        const statuses: RunStatus[] = ["CANCELLING", "PROVISIONING", "RUNNING"];
        if (this.deps.finalizer) statuses.push("FINALIZING");
        const adopted = await adoptExpired(
          pool,
          config.workerId,
          config.leaseSeconds,
          this.ownedRunIds,
          statuses,
        );
        if (adopted) {
          this.metrics.adopted();
          log.info({ runId: adopted.id, status: adopted.status }, "orchestrator adopted expired run");
          this.owned.set(adopted.id, { ...adopted, destroyed: false, recovering: true });
          if (!this.stopping) void this.reconcile(adopted.id);
          continue;
        }
        if (!hasSlot || this.stopping) break;
        const result = await claimNext(pool, {
          workerId: config.workerId,
          leaseSeconds: config.leaseSeconds,
          deadlineMinutes: config.deadlineMinutes,
          perOwnerLimit: config.perOwnerLimit,
          deferSeconds: config.deferSeconds,
        });
        if (result.kind === "empty") break;
        if (result.kind === "deferred") continue;
        const { run } = result;
        this.metrics.claimed();
        this.metrics.observePhase("queue_wait", (Date.now() - run.createdAt.getTime()) / 1000);
        log.info(
          { runId: run.id, taskId: run.taskId, model: run.model, attempt: run.attempt },
          "orchestrator claimed run",
        );
        this.owned.set(run.id, { sandboxId: null, status: run.status, destroyed: false });
        claimed++;
        if (this.stopping) break;
        this.provisioning.add(run.id);
        this.track(
          this.provision(run)
            .catch((err: unknown) => {
              log.error({ err, runId: run.id }, "orchestrator provision failed");
            })
            .finally(() => {
              this.provisioning.delete(run.id);
              return this.reconcile(run.id);
            }),
        );
      }
    } catch (err) {
      log.warn({ err }, "orchestrator claim failed");
    }
    return claimed;
  }

  private provision(run: RunRow): Promise<void> {
    return withSpan(
      "orchestrator",
      "orchestrator.provision",
      {
        parentTraceParent: run.traceParent,
        attributes: { "ca.run_id": run.id, "ca.task_id": run.taskId, "ca.model": run.model ?? "" },
      },
      async () => {
        const started = Date.now();
        try {
          await this.provisionSandbox(run, started);
        } finally {
          this.metrics.observePhase("provision", (Date.now() - started) / 1000);
        }
      },
    );
  }

  private async provisionSandbox(run: RunRow, started: number): Promise<void> {
    const { pool, provider, config, log } = this.deps;
    const { workerId, sandbox, sandboxEnv } = config;
    // Keep the token valid long enough for the sandbox to report a deadline failure.
    const expiresAt = new Date((run.deadlineAt?.getTime() ?? Date.now() + 3600_000) + 5 * 60_000);
    const token = await signRunToken(config.runTokenSecret, run.id, expiresAt);
    // The fence covers this replica's health; the lease check covers this run (its claim reply may have
    // arrived after the lease expired). The fence is checked again AFTER the query: config guarantees the
    // fence (stamped at heartbeat send) closes before any lease it renewed can expire, so an open fence at
    // create time means the lease still has time left, however slow the lease-check reply was.
    if (!this.canAct() || !(await stillLeased(pool, run.id, workerId)) || !this.canAct()) {
      return;
    }

    let sandboxId: string;
    try {
      ({ sandboxId } = await provider.create({
        runId: run.id,
        ...sandbox,
        env: {
          RUN_ID: run.id,
          RUN_TOKEN: token,
          GATEWAY_URL: sandboxEnv.gatewayUrl,
          LLM_BASE_URL: sandboxEnv.llmBaseUrl,
          GIT_BASE_URL: sandboxEnv.gitBaseUrl,
          AGENT_MODEL: run.model ?? sandboxEnv.agentModel,
        },
        labels: { [LABELS.taskId]: run.taskId },
      }));
    } catch (err) {
      if (!this.canAct()) return;
      const { run: failed } = await failRun(pool, {
        runId: run.id,
        code: "provision_failed",
        message: err instanceof Error ? err.message : String(err),
        workerId,
        requireLiveLease: true,
        from: ["PROVISIONING"],
      });
      if (failed) this.metrics.terminal("FAILED", "provision_failed");
      return;
    }

    log.info(
      { runId: run.id, sandboxId, durationMs: Date.now() - started },
      "orchestrator provisioned sandbox",
    );
    const owned = this.owned.get(run.id);
    if (owned) owned.sandboxId = sandboxId;
    if (this.canAct()) await saveSandboxId(pool, run.id, workerId, sandboxId);
  }

  /** Queues a state re-read behind any earlier reconciliation of the same run. */
  reconcile(runId: string): Promise<void> {
    const previous = this.reconciling.get(runId) ?? Promise.resolve();
    const pending = previous
      .then(() => this.reconcileRun(runId))
      .catch((err: unknown) => {
        this.deps.log.warn({ err, runId }, "orchestrator reconcile failed");
      })
      .finally(() => {
        if (this.reconciling.get(runId) === pending) this.reconciling.delete(runId);
      });
    this.reconciling.set(runId, pending);
    this.track(pending);
    return pending;
  }

  private async reconcileRun(runId: string): Promise<void> {
    const owned = this.owned.get(runId);
    if (!owned || this.provisioning.has(runId) || this.handingOff) return;
    const { pool, provider, config, log } = this.deps;
    const { workerId } = config;
    let run = await getRun(pool, runId);
    if (!run || run.workerId !== workerId) {
      this.owned.delete(runId);
      return;
    }
    if (!isTerminal(run.status) && !(await stillLeased(pool, runId, workerId))) {
      // A terminal transition clears the lease. Re-read before dropping the sandbox from tracking.
      run = await getRun(pool, runId);
      if (!run || run.workerId !== workerId || !isTerminal(run.status)) {
        this.owned.delete(runId);
        return;
      }
    }
    owned.status = run.status;
    owned.sandboxId = run.sandboxId ?? owned.sandboxId;

    if (isTerminal(run.status)) {
      this.owned.delete(runId);
      if (owned.sandboxId && !owned.destroyed && this.canAct()) await provider.destroy(owned.sandboxId);
      return;
    }
    if (!this.canAct()) return;

    if (run.status === "CANCELLING") {
      await withSpan(
        "orchestrator",
        "orchestrator.cancel",
        { parentTraceParent: run.traceParent, attributes: { "ca.run_id": runId } },
        async () => {
          const sandboxIds = owned.sandboxId
            ? [owned.sandboxId]
            : (await provider.list({ [LABELS.runId]: runId })).map(({ sandboxId }) => sandboxId);
          for (const id of sandboxIds) {
            if (!(await stillLeased(pool, runId, workerId)) || !this.canAct()) return;
            await provider.destroy(id);
            // Docker can acknowledge a remove that another caller started; wait for absence.
            if ((await provider.status(id)) !== "missing") return;
          }
          if (!this.canAct()) return;
          const cancelled = await transition(pool, {
            runId,
            to: "CANCELLED",
            from: ["CANCELLING"],
            workerId,
            requireLiveLease: true,
          });
          if (cancelled) {
            this.metrics.terminal("CANCELLED", null);
            log.info({ runId }, "orchestrator cancelled run");
          }
          this.owned.delete(runId);
        },
      );
    } else if (run.status === "FINALIZING") {
      if (owned.sandboxId) {
        await this.destroyOnce(runId, owned.sandboxId).catch(() => {
          log.warn({ runId }, "sandbox cleanup will retry");
        });
      }
      await this.finalize(runId);
    } else if (owned.recovering || run.status === "RUNNING") {
      const sandboxId = owned.sandboxId ?? (await provider.list({ [LABELS.runId]: runId }))[0]?.sandboxId;
      const action = recoveryAction(run.status, sandboxId ? await provider.status(sandboxId) : "missing");
      if (!this.canAct()) return;
      if (action === "resume" && sandboxId) {
        if (!run.sandboxId) await saveSandboxId(pool, runId, workerId, sandboxId);
        owned.recovering = false;
      } else if (action === "lost_worker" || action === "sandbox_lost") {
        owned.sandboxId = sandboxId ?? null;
        const result = await failRun(pool, {
          runId,
          workerId,
          requireLiveLease: true,
          from: [run.status],
          code: action,
          message:
            action === "lost_worker" ? "the worker stopped during provisioning" : "the sandbox is gone",
        });
        if (result.run) {
          this.metrics.terminal("FAILED", action);
          this.owned.delete(runId);
          if (sandboxId && this.canAct()) await provider.destroy(sandboxId);
        }
      }
    }
  }

  private async finalize(runId: string): Promise<void> {
    const { finalizer, config, log } = this.deps;
    const owned = this.owned.get(runId);
    if (
      !finalizer ||
      !owned ||
      this.stopping ||
      this.activeFinalizers >= config.maxFinalizers ||
      (owned.retry && owned.retry.at > this.fence.stamp())
    )
      return;
    this.activeFinalizers++;
    try {
      const outcome = await finalizer
        .attempt(runId, config.workerId, () => this.canAct(), config.finalizingMinutes)
        .catch((err: unknown) => {
          log.warn({ err, runId }, "orchestrator finalization interrupted");
          return "retry";
        });
      if (outcome === "finished") {
        this.owned.delete(runId);
      } else if (outcome === "retry") {
        const delayMs = Math.min(60_000, (owned.retry?.delayMs ?? 500) * 2);
        owned.retry = { delayMs, at: this.fence.stamp() + delayMs };
      }
    } finally {
      this.activeFinalizers--;
    }
  }

  private async destroyOnce(runId: string, sandboxId: string): Promise<void> {
    if (this.owned.get(runId)?.destroyed) return;
    await this.deps.provider.destroy(sandboxId);
    const owned = this.owned.get(runId);
    if (owned) owned.destroyed = true;
  }

  /** Renews owned leases and reconciles runs that need cleanup or may have changed owners. */
  async heartbeatOnce(): Promise<void> {
    const { pool, log, config } = this.deps;
    const ids = this.ownedRunIds;
    const sentAt = this.fence.stamp();
    if (ids.length === 0) {
      this.fence.heartbeatSucceeded(sentAt);
      return;
    }
    let renewed: Awaited<ReturnType<typeof renewLeases>>;
    try {
      renewed = await renewLeases(pool, config.workerId, ids, config.leaseSeconds);
    } catch (err) {
      this.metrics.heartbeatError();
      log.warn({ err }, "orchestrator heartbeat failed");
      return;
    }
    this.fence.heartbeatSucceeded(sentAt);
    const renewedIds = new Set(renewed.map(({ id }) => id));
    for (const { id, status } of renewed) {
      const owned = this.owned.get(id);
      if (!owned) continue;
      owned.status = status;
      if (owned.recovering || status !== "PROVISIONING") {
        if (!this.reconciling.has(id)) void this.reconcile(id);
      }
    }
    for (const id of ids) {
      if (!renewedIds.has(id) && !this.reconciling.has(id)) void this.reconcile(id);
    }
  }

  /** Fails or times out overdue runs and reconciles their current state. */
  async watchdogOnce(): Promise<void> {
    if (!this.canAct()) return;
    const { pool, log, config } = this.deps;
    const { workerId, stallMinutes, provisionMinutes, finalizingMinutes } = config;
    const overdue = await findOverdue(pool, workerId, { stallMinutes, provisionMinutes, finalizingMinutes });
    const failures = {
      deadline: {
        code: "deadline_exceeded",
        message: "the run passed its deadline",
        to: "TIMED_OUT",
        from: ["PROVISIONING", "RUNNING"],
      },
      finalize_deadline: {
        code: "finalize_deadline_exceeded",
        message: "the run passed its finalization deadline",
        from: ["FINALIZING"],
      },
      provision_timeout: {
        code: "provision_timeout",
        message: "the sandbox never connected",
        from: ["PROVISIONING"],
      },
    } satisfies Record<Exclude<OverdueReason, "stalled">, Omit<FailArgs, "runId" | "workerId">>;
    for (const { id, reason } of overdue) {
      if (!this.canAct()) break;
      // A stall must be re-checked in the failing UPDATE itself: a progress write can land between
      // findOverdue and the transition, and a run that resumed must not be failed.
      const { run, retryRunId } =
        reason === "stalled"
          ? { run: await failStalled(pool, id, workerId, stallMinutes), retryRunId: null }
          : await failRun(pool, { runId: id, workerId, requireLiveLease: true, ...failures[reason] });
      this.metrics.watchdogAction(reason);
      if (run && isTerminal(run.status)) this.metrics.terminal(run.status, run.errorCode);
      log.info(
        { runId: id, reason, status: run?.status, retryRunId },
        "orchestrator watchdog handled overdue run",
      );
      if (!this.reconciling.has(id)) void this.reconcile(id);
    }
  }

  async reapOnce(): Promise<void> {
    if (this.stopping || !this.canAct()) return;
    const { pool, provider, config, log } = this.deps;
    await reapSandboxes(
      pool,
      provider,
      log,
      config.orphanGraceMs,
      () => !this.stopping && this.canAct(),
      () => this.metrics.reaped(),
    );
  }

  /** Waits for tracked work and anything it queues to settle. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
  }

  private track(work: Promise<unknown>): void {
    this.inFlight.add(work);
    const done = () => this.inFlight.delete(work);
    void work.then(done, done);
  }

  private schedule(ms: number, loop: string, work: () => Promise<unknown>): void {
    let pending = false;
    // Polling owns the worker's lifetime even when all database sockets are closed.
    this.timers.push(
      setInterval(() => {
        if (pending || this.stopping) return;
        pending = true;
        this.track(
          Promise.resolve()
            .then(work)
            .catch((err: unknown) => {
              this.deps.log.warn({ err, loop }, "orchestrator loop failed");
            })
            .finally(() => {
              pending = false;
            }),
        );
      }, ms),
    );
  }
}

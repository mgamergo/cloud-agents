import { isTerminal } from "@ca/contracts";
import type { FailArgs, OverdueReason, Pool, RunRow } from "@ca/db";
import {
  adoptFinalizing,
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
import { signRunToken } from "@ca/server-kit";
import type { OrchestratorConfig } from "./config.ts";
import { SelfFence } from "./fence.ts";
import type { Finalizer } from "./finalizer.ts";
import { NotificationListener } from "./notifications.ts";

/** Dependencies for one orchestrator replica. */
export type OrchestratorDeps = {
  pool: Pool;
  databaseUrl: string;
  provider: SandboxProvider;
  log: Logger;
  config: OrchestratorConfig;
  finalizer?: Finalizer;
  now?: () => number;
};

type Owned = {
  sandboxId: string | null;
  destroyed: boolean;
  retry?: { delayMs: number; at: number };
};

/**
 * Claims runs, provisions sandboxes, renews leases, and reacts to run state changes.
 * Only a worker with ownership confirmed by Postgres and a healthy fence can create or destroy a sandbox.
 * The reaper handles sandboxes left behind when either check fails.
 */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly owned = new Map<string, Owned>();
  private readonly fence: SelfFence;
  private readonly listener: NotificationListener;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly reconciling = new Map<string, Promise<void>>();
  private readonly timers: NodeJS.Timeout[] = [];
  private claiming?: Promise<number>;
  private stopping = false;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.fence = new SelfFence(deps.config.selfFenceMs, deps.now);
    this.listener = new NotificationListener(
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

  /** Subscribes to run notifications, starts the polling loops, and claims available work. */
  async start(): Promise<void> {
    await this.listener.start();
    if (this.stopping) return;
    const { claimPollMs, heartbeatMs, watchdogMs } = this.deps.config;
    this.schedule(claimPollMs, "claim", () => this.claimOnce());
    this.schedule(heartbeatMs, "heartbeat", () => this.heartbeatOnce());
    this.schedule(watchdogMs, "watchdog", () => this.watchdogOnce());
    await this.claimOnce();
  }

  /** Drains queued work and expires this replica's leases so other replicas can adopt its runs. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    await this.listener.stop();
    await this.claiming;
    await this.idle();
    const { pool, log, config } = this.deps;
    const released = await releaseLeases(pool, config.workerId, this.ownedRunIds);
    log.info({ released }, "orchestrator released leases");
  }

  /** Claims and starts provisioning until the replica is at capacity or the queue is empty. */
  async claimOnce(): Promise<number> {
    if (this.stopping || !this.fence.canAct() || this.claiming) return 0;
    this.claiming = this.claimRuns();
    try {
      return await this.claiming;
    } finally {
      this.claiming = undefined;
    }
  }

  private async claimRuns(): Promise<number> {
    const { pool, log, config } = this.deps;
    let claimed = 0;
    try {
      for (let i = 0; i < 20 && this.owned.size < config.maxConcurrent; i++) {
        if (this.stopping || !this.fence.canAct()) break;
        const adopted = this.deps.finalizer
          ? await adoptFinalizing(pool, config.workerId, config.leaseSeconds, this.ownedRunIds)
          : null;
        if (adopted) {
          this.owned.set(adopted.id, { sandboxId: adopted.sandboxId, destroyed: false });
          void this.reconcile(adopted.id);
          continue;
        }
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
        this.owned.set(run.id, { sandboxId: null, destroyed: false });
        claimed++;
        this.track(
          this.provision(run).catch((err: unknown) => {
            log.error({ err, runId: run.id }, "orchestrator provision failed");
          }),
        );
      }
    } catch (err) {
      log.error({ err }, "orchestrator claim failed");
    }
    return claimed;
  }

  private async provision(run: RunRow): Promise<void> {
    const { pool, provider, config, log } = this.deps;
    const { workerId, sandbox, sandboxEnv } = config;
    // Keep the token valid long enough for the sandbox to report a deadline failure.
    const expiresAt = new Date((run.deadlineAt?.getTime() ?? Date.now() + 3600_000) + 5 * 60_000);
    const token = await signRunToken(config.runTokenSecret, run.id, expiresAt);
    // The fence covers this replica's health; the lease check covers this run (its claim reply may have
    // arrived after the lease expired). The fence is checked again AFTER the query: config guarantees the
    // fence (stamped at heartbeat send) closes before any lease it renewed can expire, so an open fence at
    // create time means the lease still has time left, however slow the lease-check reply was.
    if (!this.fence.canAct() || !(await stillLeased(pool, run.id, workerId)) || !this.fence.canAct()) {
      await this.reconcile(run.id);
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
        },
        labels: { [LABELS.taskId]: run.taskId },
      }));
    } catch (err) {
      const { run: failed } = await failRun(pool, {
        runId: run.id,
        code: "provision_failed",
        message: err instanceof Error ? err.message : String(err),
        workerId,
        from: ["PROVISIONING"],
      });
      // The CAS loses when the run moved on meanwhile (e.g. a cancel): finish it from its real state.
      if (failed) this.owned.delete(run.id);
      else await this.reconcile(run.id);
      return;
    }

    const owned = this.owned.get(run.id);
    if (owned) owned.sandboxId = sandboxId;
    const status = await saveSandboxId(pool, run.id, workerId, sandboxId);
    if (status === null) {
      try {
        const current = await getRun(pool, run.id);
        if (current && current.workerId === workerId && isTerminal(current.status) && this.fence.canAct()) {
          await provider.destroy(sandboxId);
        } else {
          let reason = "run_missing";
          if (current) {
            if (current.workerId !== workerId) reason = "ownership_changed";
            else if (!isTerminal(current.status)) reason = "run_active";
            else reason = "fence_closed";
          }
          log.warn({ runId: run.id, sandboxId, reason }, "leaving sandbox for the reaper");
        }
      } finally {
        this.owned.delete(run.id);
      }
    } else if (status !== "PROVISIONING") {
      await this.reconcile(run.id);
    }
  }

  /** Queues a state re-read behind any earlier reconciliation of the same run. */
  reconcile(runId: string): Promise<void> {
    const previous = this.reconciling.get(runId) ?? Promise.resolve();
    const pending = previous
      .then(() => this.reconcileRun(runId))
      .catch((err: unknown) => {
        this.deps.log.error({ err, runId }, "orchestrator reconcile failed");
      })
      .finally(() => {
        if (this.reconciling.get(runId) === pending) this.reconciling.delete(runId);
      });
    this.reconciling.set(runId, pending);
    this.track(pending);
    return pending;
  }

  private async reconcileRun(runId: string): Promise<void> {
    const { pool, config, log } = this.deps;
    const { workerId } = config;
    const run = await getRun(pool, runId);
    if (!run || run.workerId !== workerId) {
      this.owned.delete(runId);
      return;
    }
    const owned = this.owned.get(runId);
    const sandboxId = run.sandboxId ?? owned?.sandboxId ?? null;
    if (owned && sandboxId) owned.sandboxId = sandboxId;

    if (run.status === "CANCELLING") {
      if (!this.fence.canAct()) return;
      if (sandboxId) await this.destroyOnce(runId, sandboxId);
      await transition(pool, { runId, to: "CANCELLED", from: ["CANCELLING"], workerId });
      this.owned.delete(runId);
    } else if (run.status === "FINALIZING") {
      if (!this.fence.canAct()) return;
      if (!(await stillLeased(pool, runId, workerId))) {
        this.owned.delete(runId);
        return;
      }
      if (!this.fence.canAct()) return;
      if (sandboxId) {
        await this.destroyOnce(runId, sandboxId).catch(() => {
          log.warn({ runId }, "sandbox cleanup will retry");
        });
      }
      await this.finalize(runId);
    } else if (isTerminal(run.status)) {
      if (sandboxId && this.fence.canAct()) await this.destroyOnce(runId, sandboxId);
      this.owned.delete(runId);
    }
  }

  private async finalize(runId: string): Promise<void> {
    const { finalizer, config, log } = this.deps;
    const owned = this.owned.get(runId);
    if (!finalizer || !owned || (owned.retry && owned.retry.at > this.fence.stamp())) return;
    const outcome = await finalizer
      .attempt(runId, config.workerId, () => this.fence.canAct())
      .catch(() => {
        log.warn({ runId }, "finalization interrupted");
        return "retry";
      });
    if (outcome === "finished") {
      if (!owned.sandboxId || owned.destroyed) this.owned.delete(runId);
    } else if (outcome === "retry") {
      const delayMs = Math.min(60_000, (owned.retry?.delayMs ?? 500) * 2);
      owned.retry = { delayMs, at: this.fence.stamp() + delayMs };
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
      log.warn({ err }, "orchestrator heartbeat failed");
      return;
    }
    this.fence.heartbeatSucceeded(sentAt);
    const renewedIds = new Set(renewed.map(({ id }) => id));
    const pending = [];
    for (const { id, status } of renewed) {
      if (status === "FINALIZING") {
        if (!this.reconciling.has(id)) void this.reconcile(id);
      } else if (status === "CANCELLING") pending.push(this.reconcile(id));
    }
    for (const id of ids) {
      if (!renewedIds.has(id)) pending.push(this.reconcile(id));
    }
    await Promise.all(pending);
  }

  /** Fails or times out overdue runs and reconciles their current state. */
  async watchdogOnce(): Promise<void> {
    if (!this.fence.canAct()) return;
    const { pool, log, config } = this.deps;
    const { workerId, stallMinutes, provisionMinutes } = config;
    const overdue = await findOverdue(pool, workerId, { stallMinutes, provisionMinutes });
    const failures = {
      deadline: {
        code: "deadline_exceeded",
        message: "the run passed its deadline",
        to: "TIMED_OUT",
        from: ["PROVISIONING", "RUNNING"],
      },
      provision_timeout: {
        code: "provision_timeout",
        message: "the sandbox never connected",
        from: ["PROVISIONING"],
      },
    } satisfies Record<Exclude<OverdueReason, "stalled">, Omit<FailArgs, "runId" | "workerId">>;
    for (const { id, reason } of overdue) {
      // A stall must be re-checked in the failing UPDATE itself: a progress write can land between
      // findOverdue and the transition, and a run that resumed must not be failed.
      const { run, retryRunId } =
        reason === "stalled"
          ? { run: await failStalled(pool, id, workerId, stallMinutes), retryRunId: null }
          : await failRun(pool, { runId: id, workerId, ...failures[reason] });
      log.info(
        { runId: id, reason, status: run?.status, retryRunId },
        "orchestrator watchdog handled overdue run",
      );
      await this.reconcile(id);
    }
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
    this.timers.push(
      setInterval(() => {
        this.track(
          work().catch((err: unknown) => {
            this.deps.log.error({ err, loop }, "orchestrator loop failed");
          }),
        );
      }, ms).unref(),
    );
  }
}

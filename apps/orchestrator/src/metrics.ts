import { Counter, createTerminalRunCounter, Gauge, Histogram, type MetricsRegistry } from "@ca/server-kit";

const PHASE_DURATION_BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];

export type RunPhase = "queue_wait" | "provision" | "finalize";

/** Low-cardinality operational state, sampled when Prometheus scrapes. Never carries run or worker IDs. */
export type OrchestratorSnapshot = {
  ownedByStatus: Record<string, number>;
  sandboxSlotsUsed: number;
  activeFinalizers: number;
  fenceOpen: boolean;
};

/** Semantic metric handles, so call sites never touch label names or guard on missing metrics. */
export type OrchestratorMetrics = {
  claimed(): void;
  adopted(): void;
  terminal(status: string, errorCode: string | null): void;
  observePhase(phase: RunPhase, seconds: number): void;
  heartbeatError(): void;
  watchdogAction(reason: string): void;
  reaped(): void;
  finalizeRetry(): void;
};

export function createOrchestratorMetrics(
  metrics: MetricsRegistry,
  snapshot?: () => OrchestratorSnapshot,
): OrchestratorMetrics {
  const registers = [metrics.registry];
  const claimed = new Counter({
    name: "ca_runs_claimed_total",
    help: "Runs claimed from the queue",
    registers,
  });
  const adopted = new Counter({
    name: "ca_runs_adopted_total",
    help: "Runs adopted after their worker's lease expired",
    registers,
  });
  const terminal = createTerminalRunCounter(metrics);
  const phaseDuration = new Histogram({
    name: "ca_run_phase_duration_seconds",
    help: "Time spent in a run lifecycle phase",
    labelNames: ["phase"] as const,
    buckets: PHASE_DURATION_BUCKETS,
    registers,
  });
  new Gauge({
    name: "ca_orchestrator_owned_runs",
    help: "Runs currently tracked by this replica",
    labelNames: ["status"] as const,
    registers,
    collect() {
      if (!snapshot) return;
      this.reset();
      for (const [status, count] of Object.entries(snapshot().ownedByStatus)) {
        this.set({ status }, count);
      }
    },
  });
  new Gauge({
    name: "ca_orchestrator_sandbox_slots_used",
    help: "Sandbox slots in use by this replica",
    registers,
    collect() {
      if (snapshot) this.set(snapshot().sandboxSlotsUsed);
    },
  });
  new Gauge({
    name: "ca_orchestrator_active_finalizers",
    help: "Finalization attempts currently running",
    registers,
    collect() {
      if (snapshot) this.set(snapshot().activeFinalizers);
    },
  });
  new Gauge({
    name: "ca_orchestrator_fence_open",
    help: "Whether this replica's self-fence is open (1) or closed (0)",
    registers,
    collect() {
      if (snapshot) this.set(snapshot().fenceOpen ? 1 : 0);
    },
  });
  const heartbeatErrors = new Counter({
    name: "ca_orchestrator_heartbeat_errors_total",
    help: "Lease renewal failures",
    registers,
  });
  const watchdogActions = new Counter({
    name: "ca_orchestrator_watchdog_actions_total",
    help: "Overdue runs handled by the watchdog",
    labelNames: ["reason"] as const,
    registers,
  });
  const reapedSandboxes = new Counter({
    name: "ca_orchestrator_reaped_sandboxes_total",
    help: "Orphan sandboxes destroyed by the reaper",
    registers,
  });
  const finalizeRetries = new Counter({
    name: "ca_orchestrator_finalize_retries_total",
    help: "Finalization attempts that will be retried",
    registers,
  });
  return {
    claimed: () => claimed.inc(),
    adopted: () => adopted.inc(),
    terminal: (status, errorCode) => terminal.inc({ status, error_code: errorCode ?? "none" }),
    observePhase: (phase, seconds) => phaseDuration.observe({ phase }, seconds),
    heartbeatError: () => heartbeatErrors.inc(),
    watchdogAction: (reason) => watchdogActions.inc({ reason }),
    reaped: () => reapedSandboxes.inc(),
    finalizeRetry: () => finalizeRetries.inc(),
  };
}

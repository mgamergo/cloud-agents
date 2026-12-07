import { isTerminal, type RunStatus } from "@ca/contracts";
import { type OwnershipState, ownership, type Pool, withTx } from "@ca/db";
import type { SandboxInfo, SandboxProvider, SandboxStatus } from "@ca/sandbox-provider";
import type { Logger } from "@ca/server-kit";
import { z } from "zod";

export function recoveryAction(
  status: RunStatus,
  sandbox: SandboxStatus,
): "resume" | "finalize" | "cancel" | "lost_worker" | "sandbox_lost" | null {
  switch (status) {
    case "PROVISIONING":
      return sandbox === "running" ? "lost_worker" : "sandbox_lost";
    case "RUNNING":
      return sandbox === "running" ? "resume" : "sandbox_lost";
    case "FINALIZING":
      return "finalize";
    case "CANCELLING":
      return "cancel";
    default:
      return null;
  }
}

export function shouldReap(
  sandbox: SandboxInfo,
  run: OwnershipState | undefined,
  olderThan: number,
): boolean {
  if (sandbox.createdAt.getTime() > olderThan) return false;
  if (!run || isTerminal(run.status) || run.status === "FINALIZING" || run.status === "QUEUED") return true;
  // A live container can say hello before its ID has been saved; adoption can recover the ID by label.
  return run.sandboxId !== null && run.sandboxId !== sandbox.sandboxId;
}

const RunId = z.uuid();

export async function reapSandboxes(
  pool: Pool,
  provider: SandboxProvider,
  log: Logger,
  graceMs: number,
  canAct: () => boolean,
  onReaped?: () => void,
): Promise<void> {
  await withTx(pool, async (tx) => {
    const { rows } = await tx.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(727001) AS ok");
    if (!rows[0]?.ok || !canAct()) return;
    const sandboxes = await provider.list();
    const olderThan = Date.now() - graceMs;
    const ids = new Set(
      sandboxes.filter(({ runId }) => RunId.safeParse(runId).success).map(({ runId }) => runId),
    );
    const runs = new Map((await ownership(tx, [...ids])).map((run) => [run.id, run]));
    for (const sandbox of sandboxes) {
      if (!canAct()) break;
      if (shouldReap(sandbox, runs.get(sandbox.runId), olderThan)) {
        try {
          await provider.destroy(sandbox.sandboxId);
          log.info(
            { sandboxId: sandbox.sandboxId, runId: sandbox.runId },
            "orchestrator reaped orphan sandbox",
          );
          onReaped?.();
        } catch (err) {
          log.warn({ err, sandboxId: sandbox.sandboxId }, "sandbox reaping failed");
        }
      }
    }
  });
}

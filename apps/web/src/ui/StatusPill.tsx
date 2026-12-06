import type { RunStatus } from "@ca/contracts";

export const statusLabels: Record<RunStatus, string> = {
  QUEUED: "Queued",
  PROVISIONING: "Provisioning",
  RUNNING: "Running",
  FINALIZING: "Finalizing",
  CANCELLING: "Cancelling",
  SUCCEEDED: "Succeeded",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  TIMED_OUT: "Timed out",
};

export function StatusPill({ status }: { status: RunStatus }) {
  return (
    <span className="status-pill" data-status={status}>
      <span className="status-dot" aria-hidden="true" />
      {statusLabels[status]}
    </span>
  );
}

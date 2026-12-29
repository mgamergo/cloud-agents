import type { RunStatus } from "@ca/contracts";
import type { LucideIcon } from "lucide-react";
import { Ban, CircleCheck, CircleDashed, CircleX, ClockAlert, LoaderCircle } from "lucide-react";
import { cn } from "./cn";

const statuses: Record<RunStatus, { label: string; icon: LucideIcon; tone: string }> = {
  QUEUED: { label: "Queued", icon: CircleDashed, tone: "text-muted" },
  PROVISIONING: { label: "Starting", icon: LoaderCircle, tone: "text-run" },
  RUNNING: { label: "Running", icon: LoaderCircle, tone: "text-run" },
  FINALIZING: { label: "Publishing", icon: LoaderCircle, tone: "text-run" },
  CANCELLING: { label: "Cancelling", icon: LoaderCircle, tone: "text-muted" },
  SUCCEEDED: { label: "Succeeded", icon: CircleCheck, tone: "text-ok" },
  FAILED: { label: "Failed", icon: CircleX, tone: "text-bad" },
  CANCELLED: { label: "Cancelled", icon: Ban, tone: "text-muted" },
  TIMED_OUT: { label: "Timed out", icon: ClockAlert, tone: "text-bad" },
};

export function Status({ status, iconOnly }: { status: RunStatus; iconOnly?: boolean }) {
  const { label, icon: Icon, tone } = statuses[status];
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-medium" title={label}>
      <Icon
        size={15}
        aria-hidden="true"
        className={cn("shrink-0", tone, Icon === LoaderCircle && "animate-spin")}
      />
      <span className={iconOnly ? "sr-only" : undefined}>{label}</span>
    </span>
  );
}

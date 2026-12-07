import type { RunView, TokenUsage } from "@ca/contracts";
import { ExternalLink } from "lucide-react";
import { formatCost, formatDuration, formatTokens, relativeTime } from "../format";

export function safeTraceUrl(template: string | null | undefined, traceId: string): string | null {
  if (!template?.includes("{traceId}")) return null;
  try {
    const url = new URL(template.replaceAll("{traceId}", encodeURIComponent(traceId)));
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function timestamp(value: string | null | undefined): number | null {
  return value ? Date.parse(value) : null;
}

function phaseDurations(run: RunView): { label: string; ms: number }[] {
  const createdAt = Date.parse(run.createdAt);
  const startedAt = timestamp(run.startedAt);
  const finalizingStartedAt = timestamp(run.finalizingStartedAt);
  const finishedAt = timestamp(run.finishedAt);
  const phases: { label: string; ms: number }[] = [];
  if (startedAt !== null) phases.push({ label: "queue wait", ms: startedAt - createdAt });
  const executionEnd = finalizingStartedAt ?? finishedAt;
  if (startedAt !== null && executionEnd !== null) {
    phases.push({ label: "execution", ms: executionEnd - startedAt });
  }
  if (finalizingStartedAt !== null && finishedAt !== null) {
    phases.push({ label: "finalize", ms: finishedAt - finalizingStartedAt });
  }
  return phases;
}

export function RunDetails({
  run,
  usage,
  cost,
  modelLabel,
  traceUrl,
}: {
  run: RunView;
  usage: TokenUsage | undefined;
  cost: number | undefined;
  modelLabel: string;
  traceUrl: string | null;
}) {
  const effectiveUsage = usage ?? run;
  const effectiveCost = cost ?? run.costUsd;
  const cacheDenominator =
    effectiveUsage.inputTokens + effectiveUsage.cacheReadTokens + effectiveUsage.cacheWriteTokens;
  const cacheHitRate =
    cacheDenominator > 0 ? `${Math.round((effectiveUsage.cacheReadTokens / cacheDenominator) * 100)}%` : "—";
  const budgetUsed = effectiveUsage.inputTokens + effectiveUsage.outputTokens;
  const budgetPercent = run.tokenBudget
    ? Math.min(100, Math.max(0, (budgetUsed / run.tokenBudget) * 100))
    : 0;

  return (
    <dl className="price-list details-list">
      <span>
        <b>{run.attempt}</b>attempt
      </span>
      <span>
        <b>{modelLabel}</b>model
      </span>
      <span>
        <b>{relativeTime(run.createdAt)}</b>created
      </span>
      <span>
        <b>{formatCost(effectiveCost)}</b>cost
      </span>
      <span>
        <b>{formatTokens(effectiveUsage.inputTokens)}</b>input tokens
      </span>
      <span>
        <b>{formatTokens(effectiveUsage.outputTokens)}</b>output tokens
      </span>
      <span>
        <b>{formatTokens(effectiveUsage.cacheReadTokens)}</b>cache read tokens
      </span>
      <span>
        <b>{formatTokens(effectiveUsage.cacheWriteTokens)}</b>cache write tokens
      </span>
      <span>
        <b>{cacheHitRate}</b>cache hit rate
      </span>
      {run.tokenBudget !== undefined && (
        <span className="budget-usage">
          <b>
            {formatTokens(budgetUsed)} / {formatTokens(run.tokenBudget)}
          </b>
          token budget
          <span
            className="budget-bar"
            role="progressbar"
            aria-label="Token budget used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(budgetPercent)}
          >
            <span style={{ width: `${budgetPercent}%` }} />
          </span>
        </span>
      )}
      {phaseDurations(run).map((phase) => (
        <span key={phase.label}>
          <b>{formatDuration(phase.ms)}</b>
          {phase.label}
        </span>
      ))}
      {run.traceId && (
        <span>
          <b>
            <code>{run.traceId.slice(0, 12)}</code>
          </b>
          trace{" "}
          {traceUrl && (
            <>
              ·{" "}
              <a
                className="text-link inline-flex items-center gap-1"
                href={traceUrl}
                target="_blank"
                rel="noreferrer"
              >
                View trace <ExternalLink size={12} aria-hidden="true" />
              </a>
            </>
          )}
        </span>
      )}
      <span>
        <b>{run.baseSha?.slice(0, 8) ?? "—"}</b>base commit
      </span>
      <span>
        <b>{run.errorCode ?? "—"}</b>error
      </span>
    </dl>
  );
}

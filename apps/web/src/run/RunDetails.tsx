import type { RunView, TokenUsage } from "@ca/contracts";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { formatCost, formatTokens } from "../format";

export function safeTraceUrl(template: string | null | undefined, traceId: string): string | null {
  if (!template?.includes("{traceId}")) return null;
  try {
    const url = new URL(template.replaceAll("{traceId}", encodeURIComponent(traceId)));
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "medium" });

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-6 border-b py-2 last:border-b-0">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 text-right wrap-anywhere tabular-nums">{children}</dd>
    </div>
  );
}

export function RunDetails({
  run,
  usage,
  cost,
  modelLabel,
  traceUrl,
}: {
  run: RunView;
  usage: TokenUsage;
  cost: number;
  modelLabel: string;
  traceUrl: string | null;
}) {
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const budgetUsed = usage.inputTokens + usage.outputTokens;
  const budgetPercent = run.tokenBudget ? Math.min(100, (budgetUsed / run.tokenBudget) * 100) : 0;

  return (
    <dl className="px-4 py-2 text-sm">
      <Detail label="Model">{modelLabel}</Detail>
      <Detail label="Cost">{formatCost(cost)}</Detail>
      {run.tokenBudget !== undefined && (
        <Detail label="Token budget">
          <span className="flex items-center gap-2">
            <span
              className="h-1 w-20 overflow-hidden rounded-full bg-line"
              role="progressbar"
              aria-label="Token budget used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(budgetPercent)}
            >
              <span className="block h-full bg-ink" style={{ width: `${budgetPercent}%` }} />
            </span>
            {formatTokens(budgetUsed)} of {formatTokens(run.tokenBudget)}
          </span>
        </Detail>
      )}
      <Detail label="Input tokens">{formatTokens(usage.inputTokens)}</Detail>
      <Detail label="Output tokens">{formatTokens(usage.outputTokens)}</Detail>
      <Detail label="Cache read tokens">{formatTokens(usage.cacheReadTokens)}</Detail>
      <Detail label="Cache write tokens">{formatTokens(usage.cacheWriteTokens)}</Detail>
      <Detail label="Cache hit rate">
        {promptTokens > 0 ? `${Math.round((usage.cacheReadTokens / promptTokens) * 100)}%` : "–"}
      </Detail>
      <Detail label="Created">{dateTime.format(new Date(run.createdAt))}</Detail>
      {run.baseSha && (
        <Detail label="Base commit">
          <code>{run.baseSha.slice(0, 8)}</code>
        </Detail>
      )}
      {run.resultBranch && (
        <Detail label="Branch">
          <code>{run.resultBranch}</code>
        </Detail>
      )}
      {run.errorCode && (
        <Detail label="Error">
          <code>{run.errorCode}</code>
        </Detail>
      )}
      {run.traceId && (
        <Detail label="Trace">
          {traceUrl ? (
            <a
              className="inline-flex items-center gap-1.5 underline underline-offset-4"
              href={traceUrl}
              target="_blank"
              rel="noreferrer"
            >
              <code>{run.traceId.slice(0, 12)}</code>
              <ExternalLink size={12} aria-hidden="true" />
              <span className="sr-only">Open trace</span>
            </a>
          ) : (
            <code>{run.traceId.slice(0, 12)}</code>
          )}
        </Detail>
      )}
    </dl>
  );
}

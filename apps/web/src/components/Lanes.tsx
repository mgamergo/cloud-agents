import type { CatalogModel, RunEvent, RunView, TokenUsage } from "@ca/contracts";
import { costUsd, isTerminal } from "@ca/contracts";
import type { CSSProperties } from "react";
import { formatCost, formatDuration } from "../format";
import { classifyToolActivity } from "../lanes/classify";
import { modelById } from "../lanes/model";

function prNumber(url: string | null): string | null {
  return /\/pull\/(\d+)/.exec(url ?? "")?.[1] ?? null;
}

export function LaneLegend() {
  return (
    <ul className="legend" aria-label="Lane legend">
      <li>
        <i className="tick read" />
        Read
      </li>
      <li>
        <i className="tick shell" />
        Shell
      </li>
      <li>
        <i className="tick edit" />
        Edit
      </li>
      <li>
        <i className="tick tests-pass" />
        Tests pass
      </li>
      <li>
        <i className="tick tests-fail" />
        Tests fail
      </li>
    </ul>
  );
}

function terminalOutcome(run: RunView, status: RunView["status"]): string {
  if (run.prUrl) return "PR ready";
  if (status === "CANCELLED") return "Cancelled";
  if (status === "SUCCEEDED") return "No PR";
  return "Failed";
}

export function liveUsageFromEvents(events: readonly RunEvent[] | undefined): TokenUsage | null {
  let usage: TokenUsage | null = null;
  for (const event of events ?? []) {
    if (event.type !== "usage") continue;
    usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    usage.inputTokens += event.payload.inputTokens;
    usage.outputTokens += event.payload.outputTokens;
    usage.cacheReadTokens += event.payload.cacheReadTokens;
    usage.cacheWriteTokens += event.payload.cacheWriteTokens;
  }
  return usage;
}

export function Lanes({
  runs,
  models,
  eventsByRun = {},
  statuses = {},
  now = Date.now(),
  defaultModel,
}: {
  runs: RunView[];
  models: CatalogModel[];
  eventsByRun?: Record<string, RunEvent[]>;
  statuses?: Record<string, RunView["status"]>;
  now?: number;
  defaultModel?: string;
}) {
  if (runs.length === 0) return null;
  const start = Math.min(...runs.map((run) => Date.parse(run.startedAt ?? run.createdAt)));
  const end = Math.max(
    ...runs.map((run) =>
      run.finishedAt
        ? Date.parse(run.finishedAt)
        : statuses[run.id] || !isTerminal(run.status)
          ? now
          : Date.parse(run.createdAt),
    ),
    start + 1,
  );
  const span = Math.max(1, end - start);
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="lanes">
      <div className="axis" aria-hidden="true">
        <span />
        <div>
          {ticks.map((tick) => (
            <span key={tick}>{formatDuration(span * tick)}</span>
          ))}
        </div>
        <span />
        <span />
      </div>
      {runs.map((run) => {
        const status = statuses[run.id] ?? run.status;
        const model = modelById(models, run.model);
        const runStart = Date.parse(run.startedAt ?? run.createdAt);
        const runEnd = !run.startedAt
          ? runStart
          : run.finishedAt
            ? Date.parse(run.finishedAt)
            : isTerminal(status)
              ? runStart
              : now;
        const left = Math.max(0, Math.min(100, ((runStart - start) / span) * 100));
        const width = Math.max(1, Math.min(100 - left, ((runEnd - runStart) / span) * 100));
        const activity = classifyToolActivity(eventsByRun[run.id] ?? []);
        const liveUsage = liveUsageFromEvents(eventsByRun[run.id]);
        const liveCost = liveUsage ? costUsd(liveUsage, run.model, defaultModel) : null;
        const spent = liveCost === null ? run.costUsd : Math.max(run.costUsd, liveCost);
        const latest = activity.at(-1);
        const done = isTerminal(status);
        const pr = prNumber(run.prUrl);
        return (
          <div className="lane" style={{ "--c": model?.hue ?? "#475467" } as CSSProperties} key={run.id}>
            <div className="who">
              <span className="dot" />
              <div>
                {model?.label ?? run.model ?? "Default model"}
                <small>{done ? "Finished" : "Working"}</small>
              </div>
            </div>
            <div>
              <div className="track">
                <span className="done" style={{ left: `${left}%`, width: `${width}%` }} />
                {activity.map((tick) => (
                  <i
                    key={`${run.id}-${tick.seq}`}
                    className={`tick ${tick.kind}`}
                    title={tick.label}
                    style={{ left: `${Math.max(0, Math.min(100, ((tick.at - start) / span) * 100))}%` }}
                  />
                ))}
                {done ? (
                  <span className={`flag ${run.prUrl ? "ok" : "bad"}`} style={{ left: `${left + width}%` }}>
                    {run.prUrl ? `PR #${pr ?? "—"}` : terminalOutcome(run, status)}
                  </span>
                ) : (
                  <span className="now" style={{ left: `${left + width}%` }} />
                )}
              </div>
              <div className="doing">
                {run.prUrl
                  ? `Opened draft PR #${pr ?? "—"}`
                  : latest
                    ? latest.label
                    : done
                      ? (run.errorMessage ?? terminalOutcome(run, status))
                      : "Starting a sandbox"}
              </div>
            </div>
            <div className="stat">
              <b>{formatDuration(Math.max(0, runEnd - runStart))}</b>
              <br />
              <b>{formatCost(spent)}</b> spent
            </div>
            <span className={`pill ${run.prUrl ? "ok" : done ? "bad" : "working"}`}>
              {run.prUrl ? "PR ready" : done ? terminalOutcome(run, status) : "Working"}
            </span>
          </div>
        );
      })}
      <LaneLegend />
    </div>
  );
}

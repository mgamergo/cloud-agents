import type { RunStatus, RunView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useMemo } from "react";
import { formatDuration, formatPreciseDuration } from "../format";
import type { Item } from "../stream/reducer";
import { cn } from "../ui/cn";
import { useNow } from "../useNow";
import { axisTicks, buildTimeline, type TimelineSpan } from "./timeline";
import type { ToolSummary } from "./tool";

const legend = [
  { label: "Read", tone: "bg-muted/45" },
  { label: "Command", tone: "bg-muted" },
  { label: "Edit", tone: "bg-edit" },
  { label: "Tests passed", tone: "bg-ok" },
  { label: "Failed", tone: "bg-bad" },
] as const;

function toneOf({ kind, state }: ToolSummary): string {
  if (state === "failed") return "bg-bad";
  if (state === "running") return "bg-run";
  if (state === "stopped") return "bg-muted";
  switch (kind) {
    case "read":
      return "bg-muted/45";
    case "command":
      return "bg-muted";
    case "edit":
      return "bg-edit";
    case "test":
      return "bg-ok";
  }
}

function describe({ tool }: TimelineSpan): string {
  const what = [tool.verb, tool.target].filter(Boolean).join(" ");
  const how = tool.durationMs === null ? tool.state : formatPreciseDuration(tool.durationMs);
  return `${what} (${tool.state === "failed" ? "failed, " : ""}${how})`;
}

/** The run as a trace. Selecting a tool call opens it in the transcript. */
export function RunTimeline({
  run,
  status,
  items,
  onSelect,
}: {
  run: RunView;
  status: RunStatus;
  items: Item[];
  onSelect: (item: number) => void;
}) {
  const now = useNow(!isTerminal(status) && !run.finishedAt);
  const timeline = useMemo(() => buildTimeline(run, items, status, now), [run, items, status, now]);
  const total = Math.max(1, timeline.end - timeline.start);
  const percent = (ms: number) => `${(ms / total) * 100}%`;

  return (
    <section className="rounded-lg border" aria-labelledby="timeline-title">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2">
        <h2 id="timeline-title" className="mr-auto text-sm font-medium">
          Timeline
        </h2>
        <ul className="flex flex-wrap gap-x-4 text-xs text-muted" aria-label="Legend">
          {legend.map(({ label, tone }) => (
            <li key={label} className="flex items-center gap-1.5">
              <span className={cn("size-2 rounded-[2px]", tone)} aria-hidden="true" />
              {label}
            </li>
          ))}
        </ul>
      </header>
      <div className="grid grid-cols-[60px_minmax(0,1fr)_52px] gap-x-3 px-4 pt-2 pb-3 text-xs">
        <div className="relative col-start-2 h-5 text-muted tabular-nums" aria-hidden="true">
          {axisTicks(total).map((tick, index) => (
            <span
              key={tick}
              // A mark at the far edge would run into the duration column.
              className={cn(
                "absolute",
                tick > 0 && "-translate-x-1/2",
                tick / total > 0.96 && "hidden",
                index % 2 === 1 && "max-sm:hidden",
              )}
              style={{ left: percent(tick) }}
            >
              {tick % 1_000 === 0 ? formatDuration(tick) : formatPreciseDuration(tick)}
            </span>
          ))}
        </div>
        {timeline.phases.map((phase) => (
          <div key={phase.label} className="col-span-3 grid h-7 grid-cols-subgrid items-center">
            <span className="text-muted">{phase.label}</span>
            <div className="relative h-full border-x">
              {axisTicks(total)
                .slice(1)
                .map((tick) => (
                  <span
                    key={tick}
                    className="absolute inset-y-0 border-l"
                    style={{ left: percent(tick) }}
                    aria-hidden="true"
                  />
                ))}
              <span
                className="absolute inset-y-1.5 rounded-[3px] bg-line-strong/60"
                style={{
                  left: percent(phase.start - timeline.start),
                  width: `max(2px, ${percent(phase.end - phase.start)})`,
                }}
              />
              {phase.spans.map((span) => (
                <button
                  key={span.item}
                  type="button"
                  className={cn(
                    "absolute inset-y-1 rounded-[3px] hover:inset-y-0.5 focus-visible:z-10",
                    toneOf(span.tool),
                    span.tool.state === "running" && "animate-pulse",
                  )}
                  style={{
                    left: percent(span.start - timeline.start),
                    width: `max(4px, ${percent(span.end - span.start)})`,
                  }}
                  title={describe(span)}
                  aria-label={`Show ${describe(span)}`}
                  onClick={() => onSelect(span.item)}
                />
              ))}
            </div>
            <span className="text-right text-muted tabular-nums">
              {formatPreciseDuration(phase.end - phase.start)}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

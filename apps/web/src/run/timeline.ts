import type { RunStatus, RunView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import type { Item } from "../stream/reducer";
import { summarizeTool, type ToolSummary } from "./tool";

export type TimelineSpan = {
  /** Index of the tool call in the transcript. */
  item: number;
  start: number;
  end: number;
  tool: ToolSummary;
};
export type TimelinePhase = { label: string; start: number; end: number; spans: TimelineSpan[] };
export type Timeline = { start: number; end: number; phases: TimelinePhase[] };

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

/**
 * Lays a run out as consecutive phases with the agent's tool calls inside them. Phase edges come from
 * Postgres and tool times from the sandbox clock, so spans are clamped to the phase that contains them.
 */
export function buildTimeline(
  run: Pick<RunView, "createdAt" | "startedAt" | "finalizingStartedAt" | "finishedAt">,
  items: readonly Item[],
  status: RunStatus,
  now: number,
): Timeline {
  const start = Date.parse(run.createdAt);
  const startedAt = time(run.startedAt);
  const finalizingAt = time(run.finalizingStartedAt);
  const lastEvent = items.at(-1)?.at;
  // A terminal status can arrive over the stream just before the refreshed snapshot has finishedAt.
  const end = Math.max(start, time(run.finishedAt) ?? (isTerminal(status) ? (lastEvent ?? start) : now));
  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

  const phases: TimelinePhase[] = [
    { label: "Queued", start, end: clamp(startedAt ?? end, start, end), spans: [] },
  ];
  if (startedAt === null) return { start, end, phases };

  const agentEnd = clamp(finalizingAt ?? end, startedAt, end);
  const firstAction = items.findIndex(
    (item) => item.kind !== "log" && !(item.kind === "error" && item.code.startsWith("clone_")),
  );
  // The sandbox is ready at its last log line before the agent's first message or tool call.
  const ready = items[(firstAction === -1 ? items.length : firstAction) - 1]?.at;
  const sandboxEnd = firstAction === -1 ? agentEnd : clamp(ready ?? startedAt, startedAt, agentEnd);
  phases.push({ label: "Sandbox", start: startedAt, end: sandboxEnd, spans: [] });

  if (firstAction !== -1) {
    const spans = items.flatMap((item, index): TimelineSpan[] => {
      if (item.kind !== "tool") return [];
      const spanStart = clamp(item.at, sandboxEnd, agentEnd);
      return [
        {
          item: index,
          start: spanStart,
          end: clamp(item.result?.at ?? agentEnd, spanStart, agentEnd),
          tool: summarizeTool(item, isTerminal(status)),
        },
      ];
    });
    phases.push({ label: "Agent", start: sandboxEnd, end: agentEnd, spans });
  }
  if (finalizingAt !== null) phases.push({ label: "Publish", start: agentEnd, end, spans: [] });
  return { start, end, phases };
}

/** Round axis marks that fit the run. */
export function axisTicks(durationMs: number, maxTicks = 6): number[] {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600].map(
    (s) => s * 1_000,
  );
  const step = steps.find((candidate) => durationMs / candidate <= maxTicks) ?? durationMs / maxTicks;
  return Array.from({ length: Math.floor(durationMs / step) + 1 }, (_, index) => index * step);
}

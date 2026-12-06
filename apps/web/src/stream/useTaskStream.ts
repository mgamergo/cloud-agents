import type { RunStatus } from "@ca/contracts";
import { RunEvent, SSE_EVENTS, StatusChange } from "@ca/contracts";
import { useEffect, useState } from "react";
import { openTaskStream } from "../api";
import { eventData } from "./eventData";

export type TaskStreamState = {
  eventsByRun: Record<string, RunEvent[]>;
  statuses: Record<string, RunStatus>;
  reconnecting: boolean;
};

/** Subscribes to the multiplexed task stream and keeps per-run event history deduplicated. */
export function useTaskStream(taskId: string, enabled = true): TaskStreamState {
  const [state, setState] = useState<TaskStreamState>({
    eventsByRun: {},
    statuses: {},
    reconnecting: false,
  });

  useEffect(() => {
    if (!enabled || !taskId) return;
    setState({ eventsByRun: {}, statuses: {}, reconnecting: false });
    const source = openTaskStream(taskId);
    source.onopen = () => setState((current) => ({ ...current, reconnecting: false }));
    source.onerror = () => setState((current) => ({ ...current, reconnecting: true }));
    source.addEventListener(SSE_EVENTS.runEvent, (message) => {
      const event = eventData(message, RunEvent);
      if (!event) return;
      setState((current) => {
        const existing = current.eventsByRun[event.runId] ?? [];
        if (existing.some((item) => item.seq === event.seq)) return current;
        return {
          ...current,
          eventsByRun: {
            ...current.eventsByRun,
            [event.runId]: [...existing, event].sort((a, b) => a.seq - b.seq),
          },
        };
      });
    });
    source.addEventListener(SSE_EVENTS.status, (message) => {
      const status = eventData(message, StatusChange);
      if (!status) return;
      setState((current) => ({
        ...current,
        statuses: { ...current.statuses, [status.runId]: status.status },
      }));
    });
    return () => source.close();
  }, [taskId, enabled]);

  return state;
}

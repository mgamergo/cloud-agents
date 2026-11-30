import { RunEvent, SSE_EVENTS, StatusChange } from "@ca/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";
import { z } from "zod";
import { openRunStream } from "../api";
import { checkStreamSession, eventData } from "./eventData";
import type { Action } from "./reducer";
import { initialState, reducer } from "./reducer";

const endEvent = z.strictObject({});
const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 15_000;

export function subscribeRunStream({
  runId,
  queryClient,
  dispatch,
  setReconnecting,
}: {
  runId: string;
  queryClient: QueryClient;
  dispatch: (action: Action) => void;
  setReconnecting: (reconnecting: boolean) => void;
}): () => void {
  let source: EventSource | undefined;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = INITIAL_RETRY_MS;
  let lastSeq = 0;
  let buffer: RunEvent[] = [];
  let frame: number | undefined;

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (buffer.length === 0) return;
    dispatch({ kind: "events", events: buffer });
    buffer = [];
  }

  function stop() {
    stopped = true;
    clearTimeout(retry);
    if (frame !== undefined) cancelAnimationFrame(frame);
    source?.close();
    source = undefined;
  }

  function scheduleReconnect() {
    retry = setTimeout(() => void reconnect(), backoff);
    backoff = Math.min(backoff * 2, MAX_RETRY_MS);
  }

  async function reconnect() {
    const session = await checkStreamSession(queryClient);
    if (stopped || session === "expired") return;
    if (session === "valid") connect(lastSeq);
    else scheduleReconnect();
  }

  function connect(after?: number) {
    const current = openRunStream(runId, after);
    source = current;
    current.addEventListener("open", () => {
      if (source !== current) return;
      backoff = INITIAL_RETRY_MS;
      setReconnecting(false);
    });
    current.addEventListener(SSE_EVENTS.runEvent, (event) => {
      if (source !== current) return;
      const data = eventData(event, RunEvent);
      if (data?.runId !== runId || data.seq <= lastSeq) return;
      lastSeq = data.seq;
      buffer.push(data);
      if (buffer.length >= 500) flush();
      else frame ??= requestAnimationFrame(flush);
    });
    current.addEventListener(SSE_EVENTS.status, (event) => {
      if (source !== current) return;
      const data = eventData(event, StatusChange);
      if (data?.runId === runId) dispatch({ kind: "status", status: data.status });
    });
    current.addEventListener(SSE_EVENTS.end, (event) => {
      if (source !== current || !eventData(event, endEvent)) return;
      flush();
      dispatch({ kind: "end" });
      setReconnecting(false);
      stop();
    });
    current.addEventListener("error", () => {
      if (source !== current) return;
      setReconnecting(true);
      if (current.readyState === EventSource.CLOSED) {
        current.close();
        source = undefined;
        scheduleReconnect();
      } else {
        void checkStreamSession(queryClient);
      }
    });
  }

  connect();
  return stop;
}

export function useRunStream(runId: string) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [reconnecting, setReconnecting] = useState(false);
  const queryClient = useQueryClient();

  useEffect(() => {
    dispatch({ kind: "reset" });
    setReconnecting(false);
    return subscribeRunStream({ runId, queryClient, dispatch, setReconnecting });
  }, [queryClient, runId]);

  return { ...state, reconnecting };
}

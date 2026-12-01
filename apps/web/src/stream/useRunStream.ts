import { RunEvent, SSE_EVENTS, StatusChange } from "@ca/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";
import { z } from "zod";
import { openRunStream } from "../api";
import { eventData } from "./eventData";
import type { Action } from "./reducer";
import { initialState, reducer } from "./reducer";
import { subscribeEventSource } from "./subscribeEventSource";

const endEvent = z.strictObject({});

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
    if (frame !== undefined) cancelAnimationFrame(frame);
    unsubscribe();
  }

  const unsubscribe = subscribeEventSource({
    queryClient,
    open: (reconnecting) => openRunStream(runId, reconnecting ? lastSeq : undefined),
    onOpen: () => setReconnecting(false),
    onError: () => setReconnecting(true),
    listen(current, isCurrent) {
      current.addEventListener(SSE_EVENTS.runEvent, (event) => {
        if (!isCurrent()) return;
        const data = eventData(event, RunEvent);
        if (data?.runId !== runId || data.seq <= lastSeq) return;
        lastSeq = data.seq;
        buffer.push(data);
        if (buffer.length >= 500) flush();
        else frame ??= requestAnimationFrame(flush);
      });
      current.addEventListener(SSE_EVENTS.status, (event) => {
        if (!isCurrent()) return;
        const data = eventData(event, StatusChange);
        if (data?.runId === runId) dispatch({ kind: "status", status: data.status });
      });
      current.addEventListener(SSE_EVENTS.end, (event) => {
        if (!isCurrent() || !eventData(event, endEvent)) return;
        flush();
        dispatch({ kind: "end" });
        setReconnecting(false);
        stop();
      });
    },
  });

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

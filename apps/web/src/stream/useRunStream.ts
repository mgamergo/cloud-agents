import { RunEvent, SSE_EVENTS, StatusChange } from "@ca/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer } from "react";
import { z } from "zod";
import { openRunStream } from "../api";
import { checkStreamSession, eventData } from "./eventData";
import { initialState, reducer } from "./reducer";

const endEvent = z.strictObject({});

export function useRunStream(runId: string) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const queryClient = useQueryClient();

  useEffect(() => {
    dispatch({ kind: "reset" });
    const source = openRunStream(runId);
    let buffer: RunEvent[] = [];
    let frame: number | undefined;

    function flush() {
      frame = undefined;
      if (buffer.length === 0) return;
      dispatch({ kind: "events", events: buffer });
      buffer = [];
    }

    source.addEventListener(SSE_EVENTS.runEvent, (event) => {
      const data = eventData(event, RunEvent);
      if (data?.runId !== runId) return;
      buffer.push(data);
      frame ??= requestAnimationFrame(flush);
    });
    source.addEventListener(SSE_EVENTS.status, (event) => {
      const data = eventData(event, StatusChange);
      if (data?.runId === runId) dispatch({ kind: "status", status: data.status });
    });
    source.addEventListener(SSE_EVENTS.end, (event) => {
      if (!eventData(event, endEvent)) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      flush();
      dispatch({ kind: "end" });
      source.close();
    });
    source.addEventListener("error", () => checkStreamSession(queryClient));

    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      source.close();
    };
  }, [queryClient, runId]);

  return state;
}

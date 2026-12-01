import type { QueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { isApiStatus, meQuery } from "../api";

export function eventData<T>(event: Event, schema: z.ZodType<T>) {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
  let data: unknown;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
}

export function checkStreamSession(queryClient: QueryClient) {
  // EventSource hides the response status. Check the session without interfering with its reconnect.
  return queryClient.fetchQuery({ ...meQuery, staleTime: 0 }).then(
    () => "valid" as const,
    (error: unknown) => (isApiStatus(error, 401) ? "expired" : "unavailable"),
  );
}

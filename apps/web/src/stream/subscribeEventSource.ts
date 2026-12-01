import type { QueryClient } from "@tanstack/react-query";
import { checkStreamSession } from "./eventData";

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 15_000;

export function subscribeEventSource({
  queryClient,
  open,
  listen,
  onOpen,
  onError,
}: {
  queryClient: QueryClient;
  open: (reconnecting: boolean) => EventSource;
  listen: (source: EventSource, isCurrent: () => boolean) => void;
  onOpen: () => void;
  onError?: () => void;
}): () => void {
  let source: EventSource | undefined;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = INITIAL_RETRY_MS;

  function scheduleReconnect() {
    retry = setTimeout(() => void reconnect(), backoff);
    backoff = Math.min(backoff * 2, MAX_RETRY_MS);
  }

  async function reconnect() {
    const session = await checkStreamSession(queryClient);
    if (stopped || session === "expired") return;
    if (session === "valid") connect(true);
    else scheduleReconnect();
  }

  function connect(reconnecting: boolean) {
    const current = open(reconnecting);
    source = current;
    const isCurrent = () => source === current;
    listen(current, isCurrent);
    current.addEventListener("open", () => {
      if (!isCurrent()) return;
      backoff = INITIAL_RETRY_MS;
      onOpen();
    });
    current.addEventListener("error", () => {
      if (!isCurrent()) return;
      onError?.();
      if (current.readyState === EventSource.CLOSED) {
        current.close();
        source = undefined;
        scheduleReconnect();
      } else {
        void checkStreamSession(queryClient);
      }
    });
  }

  connect(false);
  return () => {
    stopped = true;
    clearTimeout(retry);
    source?.close();
    source = undefined;
  };
}

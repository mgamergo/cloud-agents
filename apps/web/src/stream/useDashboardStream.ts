import type { TaskList } from "@ca/contracts";
import { isTerminal, SSE_EVENTS, StatusChange } from "@ca/contracts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { openDashboardStream } from "../api";
import { checkStreamSession, eventData } from "./eventData";
import { resolveStatus } from "./reducer";

const tasksQuery = { queryKey: ["tasks"] };

function pendingPagination(queryClient: QueryClient) {
  const query = queryClient.getQueryCache().find(tasksQuery);
  if (query && query.state.fetchStatus !== "idle" && query.state.fetchMeta?.fetchMore) {
    return query.promise;
  }
}

function refreshDashboard(queryClient: QueryClient): Promise<void> {
  const pending = pendingPagination(queryClient);
  if (pending)
    return pending.then(
      () => refreshDashboard(queryClient),
      () => undefined,
    );
  return queryClient.invalidateQueries(tasksQuery);
}

export function updateDashboardStatus(
  queryClient: QueryClient,
  status: StatusChange,
): Promise<void> | undefined {
  const pending = pendingPagination(queryClient);
  const isFetching = pending !== undefined || queryClient.isFetching(tasksQuery) > 0;
  let found = false;
  let needsRefresh = false;
  queryClient.setQueriesData<InfiniteData<TaskList>>(tasksQuery, (cache) => {
    if (!cache) return cache;
    let changed = false;
    const pages = cache.pages.map((page) => {
      const match = page.items.find(
        (task) => task.id === status.taskId && task.latestRun.id === status.runId,
      );
      if (!match) return page;
      found = true;
      const current = match.latestRun.status;
      if (current === status.status || resolveStatus(status.status, current) !== status.status) return page;
      changed = true;
      if (
        isFetching ||
        isTerminal(status.status) ||
        (status.status !== "QUEUED" && !match.latestRun.startedAt)
      ) {
        needsRefresh = true;
      }
      return {
        ...page,
        items: page.items.map((task) =>
          task === match ? { ...task, latestRun: { ...task.latestRun, status: status.status } } : task,
        ),
      };
    });
    // A no-op write would clear a failed pagination request's error.
    if (changed) return { ...cache, pages };
  });
  if (found && !needsRefresh) return;
  // Adding a page also writes the cached pages as they were when pagination started.
  if (pending)
    return pending.then(
      () => updateDashboardStatus(queryClient, status),
      () => undefined,
    );
  return queryClient.invalidateQueries(tasksQuery);
}

export function useDashboardStream(ready: boolean) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!ready) return;
    const source = openDashboardStream();

    source.addEventListener("open", () => {
      // Reconnect snapshots omit runs that finished while disconnected.
      void refreshDashboard(queryClient);
    });
    source.addEventListener(SSE_EVENTS.status, (event) => {
      const status = eventData(event, StatusChange);
      if (status) void updateDashboardStatus(queryClient, status);
    });
    source.addEventListener("error", () => void checkStreamSession(queryClient));

    return () => source.close();
  }, [queryClient, ready]);
}

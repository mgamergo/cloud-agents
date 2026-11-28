import type { TaskList } from "@ca/contracts";
import { isTerminal, SSE_EVENTS, StatusChange } from "@ca/contracts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { openDashboardStream } from "../api";
import { checkStreamSession, eventData } from "./eventData";

const tasksQuery = { queryKey: ["tasks"] };

export function updateDashboardStatus(queryClient: QueryClient, status: StatusChange) {
  const isFetching = queryClient.isFetching(tasksQuery) > 0;
  let found = false;
  let needsRefresh = false;
  queryClient.setQueriesData<InfiniteData<TaskList>>(tasksQuery, (cache) => {
    if (!cache) return cache;
    const pages = cache.pages.map((page) => {
      const match = page.items.find(
        (task) => task.id === status.taskId && task.latestRun.id === status.runId,
      );
      if (!match) return page;
      found = true;
      if (match.latestRun.status === status.status) return page;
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
    return { ...cache, pages };
  });
  // Replace a fetch that could have read an older status before this event arrived.
  if (!found || needsRefresh) return queryClient.invalidateQueries(tasksQuery);
}

export function useDashboardStream(ready: boolean) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!ready) return;
    const source = openDashboardStream();

    source.addEventListener("open", () => {
      // Reconnect snapshots omit runs that finished while disconnected.
      void queryClient.invalidateQueries(tasksQuery);
    });
    source.addEventListener(SSE_EVENTS.status, (event) => {
      const status = eventData(event, StatusChange);
      if (status) void updateDashboardStatus(queryClient, status);
    });
    source.addEventListener("error", () => checkStreamSession(queryClient));

    return () => source.close();
  }, [queryClient, ready]);
}

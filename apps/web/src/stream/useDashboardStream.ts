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
  const state = queryClient.getQueryState(tasksQuery.queryKey);
  if (state?.fetchStatus === "fetching" && state.fetchMeta?.fetchMore) {
    return queryClient.refetchQueries(tasksQuery, { cancelRefetch: false });
  }
}

async function refreshDashboard(queryClient: QueryClient) {
  const pending = pendingPagination(queryClient);
  if (pending) await pending;
  await queryClient.invalidateQueries(tasksQuery);
}

export function updateDashboardStatus(
  queryClient: QueryClient,
  status: StatusChange,
): Promise<void> | undefined {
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
      const current = match.latestRun.status;
      if (current === status.status || resolveStatus(status.status, current) !== status.status) return page;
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
  if (found && !needsRefresh) return;
  const pending = pendingPagination(queryClient);
  // Adding a page also writes the cached pages as they were when pagination started.
  if (pending) return pending.then(() => updateDashboardStatus(queryClient, status));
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
    source.addEventListener("error", () => checkStreamSession(queryClient));

    return () => source.close();
  }, [queryClient, ready]);
}

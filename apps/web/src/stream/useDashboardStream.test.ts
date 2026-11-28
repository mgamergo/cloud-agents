import type { RunStatus, StatusChange, TaskList } from "@ca/contracts";
import { InfiniteQueryObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { updateDashboardStatus } from "./useDashboardStream";

const taskId = "7c697ef8-02cd-48ab-b46d-77203c640559";
const runId = "b32a32c9-53fc-43d7-b742-33f98bb91c33";
const cursor = "8c3a8574-daaa-4eb9-a5e1-832e7c181345";
const timestamp = "2026-11-28T08:00:00.000Z";

function firstPage(status: RunStatus): TaskList {
  return {
    items: [
      {
        id: taskId,
        repo: "owner/repo",
        baseBranch: "main",
        prompt: "Update the tests",
        createdAt: timestamp,
        latestRun: {
          id: runId,
          taskId,
          attempt: 1,
          status,
          errorCode: null,
          errorMessage: null,
          baseSha: null,
          resultBranch: null,
          prUrl: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          lastEventSeq: 0,
          createdAt: timestamp,
          startedAt: timestamp,
          finishedAt: null,
        },
      },
    ],
    nextCursor: cursor,
  };
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("keeps a stream update that arrives during a two-page reconnect refresh", async () => {
  const client = new QueryClient();
  const queryKey = ["tasks"];
  const secondPage: TaskList = { items: [], nextCursor: null };
  const stalePageStarted = deferred();
  const releaseStalePage = deferred();
  let status: RunStatus = "RUNNING";
  const observer = new InfiniteQueryObserver(client, {
    queryKey,
    staleTime: Infinity,
    initialPageParam: null,
    initialData: { pages: [firstPage(status), secondPage], pageParams: [null, cursor] },
    getNextPageParam: (last) => last.nextCursor,
    queryFn: async ({ pageParam }: { pageParam: string | null }) => {
      if (pageParam === null) return firstPage(status);
      if (status === "RUNNING") {
        stalePageStarted.resolve();
        await releaseStalePage.promise;
      }
      return secondPage;
    },
  });
  const unsubscribe = observer.subscribe(() => {});

  try {
    const reconnect = client.invalidateQueries({ queryKey });
    await stalePageStarted.promise;
    status = "SUCCEEDED";
    const refresh = updateDashboardStatus(client, { taskId, runId, status });
    releaseStalePage.resolve();
    await Promise.all([reconnect, refresh]);

    const pages = observer.getCurrentResult().data?.pages;
    expect(pages).toHaveLength(2);
    expect(pages?.[0]?.items[0]?.latestRun.status).toBe("SUCCEEDED");
  } finally {
    unsubscribe();
    client.clear();
  }
});

it("keeps a stream update and the page the user requested", async () => {
  const client = new QueryClient();
  const nextPageStarted = deferred();
  const releaseNextPage = deferred();
  const secondPage: TaskList = { items: [], nextCursor: null };
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["tasks"],
    staleTime: Infinity,
    initialPageParam: null,
    initialData: { pages: [firstPage("RUNNING")], pageParams: [null] },
    getNextPageParam: (last) => last.nextCursor,
    queryFn: async ({ pageParam }: { pageParam: string | null }) => {
      if (pageParam === null) return firstPage("RUNNING");
      nextPageStarted.resolve();
      await releaseNextPage.promise;
      return secondPage;
    },
  });
  const unsubscribe = observer.subscribe(() => {});

  try {
    const loadMore = observer.fetchNextPage();
    await nextPageStarted.promise;
    const update = updateDashboardStatus(client, { taskId, runId, status: "FINALIZING" });
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.latestRun.status).toBe("FINALIZING");
    releaseNextPage.resolve();
    const [loaded] = await Promise.all([loadMore, update]);

    expect(loaded.data?.pages).toHaveLength(2);
    const pages = observer.getCurrentResult().data?.pages;
    expect(pages).toHaveLength(2);
    expect(pages?.[0]?.items[0]?.latestRun.status).toBe("FINALIZING");
  } finally {
    unsubscribe();
    client.clear();
  }
});

it("resumes a paused pagination request after a new status arrives", async () => {
  const client = new QueryClient();
  const wasOnline = onlineManager.isOnline();
  const secondPage: TaskList = { items: [], nextCursor: null };
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["tasks"],
    staleTime: Infinity,
    initialPageParam: null,
    initialData: { pages: [firstPage("RUNNING")], pageParams: [null] },
    getNextPageParam: (last) => last.nextCursor,
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      pageParam === null ? firstPage("SUCCEEDED") : secondPage,
  });
  client.mount();
  const unsubscribe = observer.subscribe(() => {});

  try {
    onlineManager.setOnline(false);
    const loadMore = observer.fetchNextPage();
    expect(observer.getCurrentResult().fetchStatus).toBe("paused");

    const update = updateDashboardStatus(client, { taskId, runId, status: "SUCCEEDED" });
    onlineManager.setOnline(true);
    const [loaded] = await Promise.all([loadMore, update]);

    expect(loaded.data?.pages).toHaveLength(2);
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.latestRun.status).toBe("SUCCEEDED");
  } finally {
    unsubscribe();
    client.clear();
    client.unmount();
    onlineManager.setOnline(wasOnline);
  }
});

it("keeps a failed pagination request visible after a duplicate status", async () => {
  const client = new QueryClient();
  const releaseNextPage = deferred();
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["tasks"],
    retry: false,
    staleTime: Infinity,
    initialPageParam: null,
    initialData: { pages: [firstPage("RUNNING")], pageParams: [null] },
    getNextPageParam: (last) => last.nextCursor,
    queryFn: async ({ pageParam }: { pageParam: string | null }) => {
      if (pageParam === null) return firstPage("RUNNING");
      await releaseNextPage.promise;
      throw new Error("Page two unavailable");
    },
  });
  const unsubscribe = observer.subscribe(() => {});

  try {
    const loadMore = observer.fetchNextPage();
    const status: StatusChange = { taskId, runId, status: "FINALIZING" };
    const update = updateDashboardStatus(client, status);
    releaseNextPage.resolve();
    const [loaded] = await Promise.all([loadMore, update]);

    expect(loaded.isFetchNextPageError).toBe(true);
    await updateDashboardStatus(client, status);
    expect(observer.getCurrentResult().isFetchNextPageError).toBe(true);
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.latestRun.status).toBe("FINALIZING");
  } finally {
    unsubscribe();
    client.clear();
  }
});

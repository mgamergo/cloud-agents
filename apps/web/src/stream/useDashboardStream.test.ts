import { type RunStatus, SSE_EVENTS, type StatusChange, type TaskList } from "@ca/contracts";
import { InfiniteQueryObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { subscribeDashboardStream, updateDashboardStatus } from "./useDashboardStream";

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
          model: null,
          lastEventSeq: 0,
          createdAt: timestamp,
          startedAt: timestamp,
          finishedAt: null,
        },
        get runs() {
          return [this.latestRun];
        },
        models: [null],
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

class DashboardEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly CLOSED = 2;
  static readonly instances: DashboardEventSource[] = [];
  readyState = DashboardEventSource.CONNECTING;

  constructor() {
    super();
    DashboardEventSource.instances.push(this);
  }

  close() {
    this.readyState = DashboardEventSource.CLOSED;
  }
}

function dashboardSource(index: number): DashboardEventSource {
  const source = DashboardEventSource.instances[index];
  if (!source) throw new Error(`missing dashboard stream at index ${index}`);
  return source;
}

it("refetches a task that finished during a LISTEN outage on the same EventSource", async () => {
  vi.stubGlobal("EventSource", DashboardEventSource);
  const client = new QueryClient();
  const refresh = vi.spyOn(client, "invalidateQueries");
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["tasks"],
    staleTime: Infinity,
    initialPageParam: null,
    initialData: { pages: [firstPage("QUEUED")], pageParams: [null] },
    queryFn: () => firstPage("SUCCEEDED"),
    getNextPageParam: () => null,
  });
  const unsubscribe = observer.subscribe(() => {});
  const stop = subscribeDashboardStream(client);

  try {
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.latestRun.status).toBe("QUEUED");
    dashboardSource(0).dispatchEvent(new MessageEvent(SSE_EVENTS.dashboardResync, { data: "{}" }));
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ queryKey: ["tasks"] });
    await refresh.mock.results[0]?.value;
    expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.latestRun.status).toBe("SUCCEEDED");
    expect(DashboardEventSource.instances).toHaveLength(1);
  } finally {
    stop();
    unsubscribe();
    client.clear();
    DashboardEventSource.instances.length = 0;
    vi.unstubAllGlobals();
  }
});

it("backs off only after the dashboard source closes and cancels retries on cleanup", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", DashboardEventSource);
  vi.stubGlobal("fetch", async () => Response.json({ id: "dev:viewer", name: "Viewer" }));
  const client = new QueryClient();
  const stop = subscribeDashboardStream(client);

  try {
    const first = dashboardSource(0);
    first.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(DashboardEventSource.instances).toHaveLength(1);
    expect(first.readyState).toBe(DashboardEventSource.CONNECTING);

    first.close();
    first.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(999);
    expect(DashboardEventSource.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const second = dashboardSource(1);

    second.close();
    second.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(DashboardEventSource.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const third = dashboardSource(2);

    third.close();
    third.dispatchEvent(new Event("error"));
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(DashboardEventSource.instances).toHaveLength(3);
  } finally {
    stop();
    client.clear();
    DashboardEventSource.instances.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

import type { Me, RunStatus, TaskView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useOutletContext } from "react-router";
import { getTasks, logout, requestMessage } from "../api";
import { formatCost, formatDuration, relativeTime } from "../format";
import { useDashboardStream } from "../stream/useDashboardStream";
import { Button } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { StatusPill } from "../ui/StatusPill";
import { NewTaskSheet } from "./NewTaskSheet";

const filters = ["All", "Active", "Succeeded", "Failed", "Cancelled"] as const;
type Filter = (typeof filters)[number];

function matches(filter: Filter, status: RunStatus) {
  switch (filter) {
    case "All":
      return true;
    case "Active":
      return !isTerminal(status);
    case "Succeeded":
      return status === "SUCCEEDED";
    case "Failed":
      return status === "FAILED" || status === "TIMED_OUT";
    case "Cancelled":
      return status === "CANCELLED";
  }
}

function TaskRow({ task, now }: { task: TaskView; now: number }) {
  const run = task.latestRun;
  const started = run.startedAt;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : isTerminal(run.status) ? null : now;
  const duration = started && end !== null ? end - Date.parse(started) : null;
  const firstLine = task.prompt.split(/\r?\n/, 1)[0];
  return (
    <li>
      <Link to={`/tasks/${task.id}`} className="task-row">
        <StatusPill status={run.status} />
        <span className="task-copy">
          <span className="task-repo">{task.repo}</span>
          <span className="task-prompt">{firstLine}</span>
        </span>
        <span className="task-metrics">
          <time dateTime={task.createdAt} title={new Date(task.createdAt).toLocaleString()}>
            {relativeTime(task.createdAt)}
          </time>
          <span>{duration === null ? "—" : formatDuration(duration)}</span>
          <span>{formatCost(run.costUsd)}</span>
        </span>
      </Link>
    </li>
  );
}

export async function endSession(
  signOutIdentity: (() => Promise<void>) | undefined,
  logoutApi: () => Promise<void>,
): Promise<void> {
  // Clear the identity provider first: if it fails, the app session must remain usable for a retry.
  await signOutIdentity?.();
  await logoutApi();
}

export function DashboardContent({ signOutIdentity }: { signOutIdentity?: () => Promise<void> }) {
  const me = useOutletContext<Me>();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<Filter>("All");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draft, setDraft] = useState<ComponentProps<typeof NewTaskSheet>["draft"]>(null);
  const [now, setNow] = useState(Date.now);
  const tasks = useInfiniteQuery({
    queryKey: ["tasks"],
    initialPageParam: null,
    queryFn: ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) =>
      getTasks(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
  });
  useDashboardStream(tasks.data !== undefined);

  const signOut = useMutation({
    mutationFn: () => endSession(signOutIdentity, logout),
    onSuccess: async () => {
      await navigate("/login", { replace: true });
      queryClient.clear();
    },
  });

  function openSheet() {
    if (!draft) setDraft({ key: crypto.randomUUID(), repo: "", baseBranch: "", prompt: "" });
    setSheetOpen(true);
  }

  const loadedTasks = tasks.data?.pages.flatMap((page) => page.items) ?? [];
  const visibleTasks = loadedTasks.filter((task) => matches(filter, task.latestRun.status));
  const ticking = visibleTasks.some((task) => !isTerminal(task.latestRun.status));
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const newTask = (
    <Button variant="primary" onClick={openSheet}>
      New task
    </Button>
  );

  return (
    <>
      <header className="top-bar">
        <div className="top-bar-inner">
          <span className="product-name">Cloud Agents</span>
          <div className="flex min-w-0 items-center gap-3">
            <span className="truncate text-sm text-muted" title={me.name}>
              {me.name}
            </span>
            <Button size="sm" variant="ghost" onClick={() => signOut.mutate()} loading={signOut.isPending}>
              Sign out
            </Button>
          </div>
        </div>
      </header>
      <main className="page">
        {signOut.isError && (
          <p role="alert">{requestMessage(signOut.error, "Could not sign out. Try again.")}</p>
        )}
        <div className="page-heading">
          <h1>Tasks</h1>
          {newTask}
        </div>
        <fieldset className="filters">
          <legend className="sr-only">Filter tasks by status</legend>
          {filters.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={filter === option}
              onClick={() => setFilter(option)}
            >
              {option}
            </button>
          ))}
        </fieldset>
        {tasks.isPending && (
          <Empty>
            <span role="status">Loading tasks…</span>
          </Empty>
        )}
        {tasks.isError && (
          <Empty
            action={
              <Button
                onClick={() => void (tasks.isFetchNextPageError ? tasks.fetchNextPage() : tasks.refetch())}
              >
                Try again
              </Button>
            }
          >
            <span role="alert">{requestMessage(tasks.error, "Could not load tasks.")}</span>
          </Empty>
        )}
        {tasks.data && loadedTasks.length === 0 && (
          <Empty action={newTask}>No tasks yet. Start one to see the agent work here.</Empty>
        )}
        {loadedTasks.length > 0 && visibleTasks.length === 0 && (
          <Empty>No loaded tasks match this filter.</Empty>
        )}
        {visibleTasks.length > 0 && (
          <ul className="panel task-list" aria-label="Tasks">
            {visibleTasks.map((task) => (
              <TaskRow task={task} now={now} key={task.id} />
            ))}
          </ul>
        )}
        {tasks.hasNextPage && !tasks.isFetchNextPageError && (
          <Button
            className="self-start"
            onClick={() => {
              if (queryClient.isFetching({ queryKey: ["tasks"], exact: true }) === 0) {
                void tasks.fetchNextPage({ cancelRefetch: false });
              }
            }}
            loading={tasks.isFetchingNextPage}
            disabled={tasks.isFetching}
          >
            {tasks.isFetchingNextPage ? "Loading more…" : "Load more"}
          </Button>
        )}
      </main>
      <NewTaskSheet
        open={sheetOpen}
        draft={draft}
        onChange={setDraft}
        onClose={() => setSheetOpen(false)}
        onSuccess={() => {
          setSheetOpen(false);
          setDraft(null);
        }}
      />
    </>
  );
}

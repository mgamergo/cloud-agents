import type { TaskView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { GitPullRequestDraft } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { getModels, getTasks, requestMessage } from "../api";
import { Page } from "../components/Page";
import { firstLine, formatCost, formatDuration, pullRequestNumber, relativeTime } from "../format";
import { modelLabel } from "../models";
import { useDashboardStream } from "../stream/useDashboardStream";
import { Button } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { Status } from "../ui/Status";
import { useNow } from "../useNow";
import { Composer } from "./Composer";

const examples = [
  "Fix the failing test",
  "Add tests for the edge cases in the date parser",
  "Replace the deprecated API calls",
];

const rowGrid =
  "grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 lg:grid-cols-[20px_minmax(0,1fr)_200px_150px_72px_72px_104px_80px]";

function TaskRow({ task, model, now }: { task: TaskView; model: string; now: number }) {
  const run = task.latestRun;
  const elapsed = run.startedAt
    ? formatDuration((run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt))
    : "–";
  return (
    <li className={`relative min-h-11 border-t py-2 text-sm transition-colors hover:bg-hover ${rowGrid}`}>
      <Status status={run.status} iconOnly />
      <div className="min-w-0">
        <Link className="block truncate font-medium after:absolute after:inset-0" to={`/runs/${run.id}`}>
          {firstLine(task.prompt)}
        </Link>
        <p className="truncate text-xs text-muted lg:hidden">
          {task.repo}, {elapsed}, {formatCost(run.costUsd)}
        </p>
      </div>
      <span className="truncate text-muted max-lg:hidden">{task.repo}</span>
      <span className="truncate text-muted max-lg:hidden">{model}</span>
      <span className="text-right text-muted tabular-nums max-lg:hidden">{elapsed}</span>
      <span className="text-right text-muted tabular-nums max-lg:hidden">{formatCost(run.costUsd)}</span>
      <span className="min-w-0 lg:pl-4">
        {run.prUrl ? (
          <a
            className="relative z-10 flex items-center gap-1.5 font-medium underline-offset-4 hover:underline"
            href={run.prUrl}
            target="_blank"
            rel="noreferrer"
          >
            <GitPullRequestDraft size={14} className="shrink-0 text-ok" aria-hidden="true" />
            <span className="sr-only">Pull request</span>
            <span className="truncate">{pullRequestNumber(run.prUrl) ?? "Open"}</span>
          </a>
        ) : (
          run.status === "SUCCEEDED" && <span className="text-muted">No changes</span>
        )}
      </span>
      <time className="text-right text-muted max-lg:hidden" dateTime={task.createdAt}>
        {relativeTime(task.createdAt, now)}
      </time>
    </li>
  );
}

function TaskGroup({ title, tasks, now }: { title: string; tasks: TaskView[]; now: number }) {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  if (tasks.length === 0) return null;
  return (
    <section aria-label={title} className="overflow-hidden rounded-lg border">
      <header className={`h-9 bg-sunken text-xs text-muted ${rowGrid}`}>
        <h2 className="col-span-2 text-sm font-medium text-ink">{title}</h2>
        <span className="max-lg:hidden">Repository</span>
        <span className="max-lg:hidden">Model</span>
        <span className="text-right max-lg:hidden">Time</span>
        <span className="text-right max-lg:hidden">Cost</span>
        <span className="lg:pl-4">Pull request</span>
        <span className="text-right max-lg:hidden">Created</span>
      </header>
      <ul>
        {tasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            model={modelLabel(models.data, task.latestRun.model)}
            now={now}
          />
        ))}
      </ul>
    </section>
  );
}

export function TasksPage() {
  const [params] = useSearchParams();
  const requestedRepo = params.get("repo");
  const [prompt, setPrompt] = useState("");
  const tasks = useInfiniteQuery({
    queryKey: ["tasks"],
    initialPageParam: null,
    queryFn: ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) =>
      getTasks(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
  });
  useDashboardStream(tasks.data !== undefined);
  const items = useMemo(() => tasks.data?.pages.flatMap((page) => page.items) ?? [], [tasks.data]);
  const active = items.filter((task) => !isTerminal(task.latestRun.status));
  const finished = items.filter((task) => isTerminal(task.latestRun.status));
  const now = useNow(active.length > 0);

  return (
    <Page title="Tasks" bar={<h1 className="text-sm font-medium">Tasks</h1>}>
      <div className="grid gap-8">
        <Composer
          // Choosing a repository in the sidebar resets its branch, but keeps what was typed.
          key={requestedRepo}
          repo={requestedRepo}
          prompt={prompt}
          onPromptChange={setPrompt}
        />
        <div className="grid gap-4">
          {tasks.isPending && (
            <Empty>
              <span role="status">Loading tasks…</span>
            </Empty>
          )}
          {tasks.isError && (
            <Empty action={<Button onClick={() => void tasks.refetch()}>Try again</Button>}>
              <span role="alert">{requestMessage(tasks.error, "Could not load tasks.")}</span>
            </Empty>
          )}
          {tasks.data && items.length === 0 && (
            <div className="rounded-lg border">
              <Empty
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    {examples.map((example) => (
                      <Button key={example} onClick={() => setPrompt(example)}>
                        {example}
                      </Button>
                    ))}
                  </div>
                }
              >
                <p className="font-medium text-ink">No tasks yet</p>
                <p className="max-w-md">
                  Describe a change above, or start from an example. The agent works in its own sandbox and
                  opens a draft pull request when it's done.
                </p>
              </Empty>
            </div>
          )}
          <TaskGroup title="Active" tasks={active} now={now} />
          <TaskGroup title="Finished" tasks={finished} now={now} />
          {tasks.hasNextPage && (
            <Button
              className="justify-self-center"
              onClick={() => void tasks.fetchNextPage()}
              disabled={tasks.isFetching}
            >
              {tasks.isFetchingNextPage ? "Loading…" : "Load more"}
            </Button>
          )}
        </div>
      </div>
    </Page>
  );
}

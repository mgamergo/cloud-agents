import type { RunView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router";
import { getTask, isApiStatus, requestMessage, retryTask } from "../api";
import { formatCost, formatDuration, relativeTime } from "../format";
import { Button } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { StatusPill } from "../ui/StatusPill";

function Attempt({ run }: { run: RunView }) {
  const duration = run.startedAt
    ? formatDuration((run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.startedAt))
    : null;
  return (
    <li className="attempt">
      <div className="flex flex-wrap items-center gap-3">
        <Link to={`/runs/${run.id}`} className="text-link font-semibold">
          Attempt {run.attempt}
        </Link>
        <StatusPill status={run.status} />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
        {run.startedAt ? (
          <time dateTime={run.startedAt}>Started {relativeTime(run.startedAt)}</time>
        ) : (
          <span>Waiting to start</span>
        )}
        {duration && <span>{duration}</span>}
        <span>{formatCost(run.costUsd)}</span>
      </div>
      {run.errorMessage && <p className="break-anywhere">{run.errorMessage}</p>}
      {run.prUrl && (
        <a
          className="text-link inline-flex items-center gap-1"
          href={run.prUrl}
          target="_blank"
          rel="noreferrer"
        >
          Pull request <ExternalLink size={14} aria-hidden="true" />
        </a>
      )}
    </li>
  );
}

export function TaskPage() {
  const { taskId = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const taskKey = ["task", taskId];
  const task = useQuery({
    queryKey: taskKey,
    queryFn: ({ signal }) => getTask(taskId, signal),
    refetchInterval: ({ state }) =>
      state.data?.runs.some(({ status }) => !isTerminal(status)) ? 5_000 : false,
  });
  const retry = useMutation({
    mutationFn: () => retryTask(taskId),
    onSuccess: ({ runId }) => {
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: taskKey });
      void navigate(`/runs/${runId}`);
    },
    onError: (error) => {
      if (isApiStatus(error, 409)) void task.refetch();
    },
  });
  const attempts = task.data?.runs.toSorted((a, b) => b.attempt - a.attempt) ?? [];
  const latest = attempts[0];

  return (
    <main className="page">
      <Link className="back-link" to="/">
        <ArrowLeft size={16} aria-hidden="true" /> Tasks
      </Link>
      {task.isPending && (
        <Empty>
          <span role="status">Loading task…</span>
        </Empty>
      )}
      {task.isError && (
        <Empty
          action={
            <Button onClick={() => void task.refetch()} loading={task.isFetching}>
              Try again
            </Button>
          }
        >
          <span role="alert">{requestMessage(task.error, "Could not load the task.")}</span>
        </Empty>
      )}
      {task.data && (
        <>
          <header className="grid gap-3">
            <h1 className="prompt-heading">{task.data.prompt}</h1>
            <p className="break-anywhere text-muted">
              {task.data.repo} / {task.data.baseBranch}
            </p>
          </header>
          <section className="grid gap-4" aria-labelledby="attempts-title">
            <div className="page-heading">
              <h2 id="attempts-title">Attempts</h2>
              {latest && isTerminal(latest.status) && (
                <Button variant="primary" onClick={() => retry.mutate()} loading={retry.isPending}>
                  {retry.isPending ? "Retrying…" : "Retry"}
                </Button>
              )}
            </div>
            {retry.isError && (
              <p role="alert">{requestMessage(retry.error, "Could not retry the task. Try again.")}</p>
            )}
            <ul className="panel task-list">
              {attempts.map((run) => (
                <Attempt key={run.id} run={run} />
              ))}
            </ul>
          </section>
        </>
      )}
    </main>
  );
}

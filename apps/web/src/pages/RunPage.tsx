import type { RunStatus, RunView } from "@ca/contracts";
import { costUsd, isTerminal } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { cancelRun, getRun, getTask, isApiStatus, requestMessage } from "../api";
import { formatCost, formatDuration, formatTokens } from "../format";
import { initialState, resolveStatus } from "../stream/reducer";
import { useRunStream } from "../stream/useRunStream";
import { Button } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { StatusPill } from "../ui/StatusPill";
import { Tabs } from "../ui/Tabs";
import { DiffView } from "./DiffView";
import { Transcript } from "./Transcript";

type RunTab = "transcript" | "diff";

function Elapsed({ run, status }: { run: RunView; status: RunStatus }) {
  const [now, setNow] = useState(Date.now);
  const ticking = Boolean(run.startedAt && !run.finishedAt && !isTerminal(status));
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  if (!run.startedAt) return null;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  return <span>{formatDuration(end - Date.parse(run.startedAt))} elapsed</span>;
}

function RunDetail({ runId }: { runId: string }) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<RunTab>("transcript");
  const [confirming, setConfirming] = useState(false);
  const stream = useRunStream(runId);
  const runQuery = useQuery({
    queryKey: ["run", runId],
    queryFn: ({ signal }) => getRun(runId, signal),
  });
  const run = runQuery.data;
  const taskId = run?.taskId ?? "";
  const task = useQuery({
    queryKey: ["task", taskId],
    queryFn: ({ signal }) => getTask(taskId, signal),
    enabled: Boolean(taskId),
  });
  const cancel = useMutation({
    mutationFn: () => cancelRun(runId),
    onSuccess: ({ status }) => {
      queryClient.setQueryData<RunView>(["run", runId], (value) => value && { ...value, status });
      setConfirming(false);
    },
    onError: (error) => {
      if (isApiStatus(error, 409)) void runQuery.refetch();
    },
  });

  useEffect(() => {
    if (!stream.status && !stream.ended) return;
    void queryClient.invalidateQueries({ queryKey: ["run", runId] });
    if (stream.ended && taskId) {
      void queryClient.invalidateQueries({ queryKey: ["task", taskId] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    }
  }, [queryClient, runId, stream.status, stream.ended, taskId]);

  const status = resolveStatus(stream.status, run?.status);
  const canCancel = status === "QUEUED" || status === "PROVISIONING" || status === "RUNNING";
  const canDiff = status !== undefined && (status === "FINALIZING" || isTerminal(status));
  const activeTab = canDiff ? tab : "transcript";
  const usage = stream.usage === initialState.usage ? run : stream.usage;
  const cost = stream.usage === initialState.usage ? run?.costUsd : costUsd(stream.usage);

  return (
    <main className="page">
      <Link className="back-link" to={run ? `/tasks/${run.taskId}` : "/"}>
        <ArrowLeft size={16} aria-hidden="true" /> {run ? "Task" : "Tasks"}
      </Link>
      {runQuery.isPending && (
        <Empty>
          <span role="status">Loading run…</span>
        </Empty>
      )}
      {runQuery.isError && (
        <Empty
          action={
            <Button onClick={() => void runQuery.refetch()} loading={runQuery.isFetching}>
              Try again
            </Button>
          }
        >
          <span role="alert">{requestMessage(runQuery.error, "Could not load the run.")}</span>
        </Empty>
      )}
      {run && status && (
        <>
          <header className="grid gap-4">
            <h1 className="prompt-heading">{task.data?.prompt ?? `Attempt ${run.attempt}`}</h1>
            {task.isError && (
              <div className="flex flex-wrap items-center gap-3">
                <p role="alert">{requestMessage(task.error, "Could not load the task prompt.")}</p>
                <Button size="sm" onClick={() => void task.refetch()} loading={task.isFetching}>
                  Try again
                </Button>
              </div>
            )}
            <div className="run-header">
              <div className="run-metrics">
                <span role="status">
                  <StatusPill status={status} />
                </span>
                {stream.reconnecting && <span className="text-sm text-muted">Reconnecting…</span>}
                <Elapsed run={run} status={status} />
                {usage && (
                  <span title={`${formatTokens(usage.cacheReadTokens)} cache read tokens`}>
                    {formatTokens(usage.inputTokens + usage.outputTokens)} tokens
                  </span>
                )}
                {cost !== undefined && <span>{formatCost(cost)}</span>}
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
              </div>
              {canCancel && !cancel.isSuccess && !confirming && (
                <Button size="sm" variant="danger" onClick={() => setConfirming(true)}>
                  Cancel
                </Button>
              )}
              {cancel.isSuccess && (
                <p className="text-sm text-muted" role="status">
                  Cancel requested
                </p>
              )}
            </div>
            {canCancel && confirming && (
              <div className="panel cancel-confirm">
                <p>Cancel this run?</p>
                <Button size="sm" onClick={() => setConfirming(false)} disabled={cancel.isPending}>
                  Keep running
                </Button>
                <Button size="sm" variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending}>
                  {cancel.isPending ? "Requesting cancellation…" : "Cancel run"}
                </Button>
              </div>
            )}
            {cancel.isError && (
              <p role="alert">{requestMessage(cancel.error, "Could not cancel the run. Try again.")}</p>
            )}
          </header>
          <section className="grid min-w-0 gap-4" aria-label="Run output">
            <Tabs<RunTab>
              label="Run output"
              tabs={[
                { value: "transcript", label: "Transcript" },
                { value: "diff", label: "Diff", disabled: !canDiff },
              ]}
              value={activeTab}
              onChange={setTab}
              keepMounted="transcript"
            >
              {(panel) =>
                panel === "transcript" ? (
                  <Transcript
                    key={runId}
                    items={stream.items}
                    drafts={stream.drafts}
                    status={status}
                    ended={stream.ended}
                  />
                ) : (
                  <DiffView runId={runId} status={status} />
                )
              }
            </Tabs>
          </section>
        </>
      )}
    </main>
  );
}

export function RunPage() {
  const { runId = "" } = useParams();
  return <RunDetail key={runId} runId={runId} />;
}

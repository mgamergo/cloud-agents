import type { RunStatus, RunView } from "@ca/contracts";
import { costUsd, isTerminal } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  addTaskRun,
  cancelRun,
  getModels,
  getPublicConfig,
  getRun,
  getTask,
  isApiStatus,
  requestMessage,
  retryRun,
} from "../api";
import { formatCost, formatDuration, formatTokens } from "../format";
import { modelById } from "../lanes/model";
import { initialState, resolveStatus } from "../stream/reducer";
import { useRunStream } from "../stream/useRunStream";
import { Button } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { StatusPill } from "../ui/StatusPill";
import { DiffView } from "./DiffView";
import { RunDetails, safeTraceUrl } from "./RunDetails";
import { Transcript } from "./Transcript";

type SideTab = "changes" | "pull-request" | "details";

function Elapsed({ run, status }: { run: RunView; status: RunStatus }) {
  const [now, setNow] = useState(Date.now);
  const ticking = Boolean(run.startedAt && !run.finishedAt && !isTerminal(status));
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (!run.startedAt) return null;
  return (
    <span>
      {formatDuration((run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt))}{" "}
      elapsed
    </span>
  );
}

function TryAnotherModel({ taskId, used }: { taskId: string; used: (string | null)[] }) {
  const navigate = useNavigate();
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const [model, setModel] = useState("");
  const configuredDefault = models.data?.configuredDefault;
  const effectiveUsed = used.map((id) => id ?? configuredDefault);
  const available = (models.data?.items ?? []).filter((entry) => !effectiveUsed.includes(entry.id));
  const choice = model || available[0]?.id || "";
  const add = useMutation({
    mutationFn: () => addTaskRun(taskId, choice),
    onSuccess: ({ runId }) => void navigate(`/runs/${runId}`),
  });
  if (!available.length || new Set(effectiveUsed).size >= 4) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <select
        aria-label="Try another model"
        value={choice}
        onChange={(event) => setModel(event.target.value)}
      >
        {available.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.label}
          </option>
        ))}
      </select>
      <button
        className="btn sm"
        type="button"
        onClick={() => add.mutate()}
        disabled={add.isPending || !choice}
      >
        Try another model
      </button>
      {add.isError && (
        <span role="alert">{requestMessage(add.error, "Couldn't start the other model. Try again.")}</span>
      )}
    </span>
  );
}

function RunDetail({ runId }: { runId: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [sideTab, setSideTab] = useState<SideTab>("changes");
  const [confirming, setConfirming] = useState(false);
  const stream = useRunStream(runId);
  const runQuery = useQuery({ queryKey: ["run", runId], queryFn: ({ signal }) => getRun(runId, signal) });
  const run = runQuery.data;
  const taskId = run?.taskId ?? "";
  const task = useQuery({
    queryKey: ["task", taskId],
    queryFn: ({ signal }) => getTask(taskId, signal),
    enabled: Boolean(taskId),
  });
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const publicConfig = useQuery({
    queryKey: ["public-config"],
    queryFn: ({ signal }) => getPublicConfig(signal),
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
  const retry = useMutation({
    mutationFn: () => retryRun(runId),
    onSuccess: ({ runId: nextRunId }) => void navigate(`/runs/${nextRunId}`),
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
  const terminal = status !== undefined && isTerminal(status);
  const defaultModelId = models.data?.configuredDefault;
  const hasStreamUsage = stream.usage !== initialState.usage;
  const usage =
    terminal && run
      ? run
      : hasStreamUsage && run
        ? {
            inputTokens: Math.max(run.inputTokens, stream.usage.inputTokens),
            outputTokens: Math.max(run.outputTokens, stream.usage.outputTokens),
            cacheReadTokens: Math.max(run.cacheReadTokens, stream.usage.cacheReadTokens),
            cacheWriteTokens: Math.max(run.cacheWriteTokens, stream.usage.cacheWriteTokens),
          }
        : hasStreamUsage
          ? stream.usage
          : run;
  const cost =
    terminal && run
      ? run.costUsd
      : usage
        ? Math.max(run?.costUsd ?? 0, costUsd(usage, run?.model, defaultModelId))
        : undefined;
  const model = modelById(models.data?.items, run?.model);
  const traceUrl = run?.traceId ? safeTraceUrl(publicConfig.data?.traceUrlTemplate, run.traceId) : null;

  return (
    <div className="run-page">
      <Link className="back-link" to={run ? `/tasks/${run.taskId}` : "/"}>
        <ArrowLeft size={16} aria-hidden="true" /> {run ? "Back to task" : "Home"}
      </Link>
      {runQuery.isPending && (
        <Empty>
          <span role="status">Loading run…</span>
        </Empty>
      )}
      {runQuery.isError && (
        <Empty action={<Button onClick={() => void runQuery.refetch()}>Try again</Button>}>
          <span role="alert">{requestMessage(runQuery.error, "Could not load the run.")}</span>
        </Empty>
      )}
      {run && status && (
        <>
          <header className="task-hero">
            <div className="eyebrow">{model?.label ?? "Agent run"}</div>
            <h1>{task.data?.prompt ?? `Attempt ${run.attempt}`}</h1>
            <div className="run-header">
              <div className="run-metrics">
                <span role="status">
                  <StatusPill status={status} />
                </span>
                {stream.reconnecting && <span className="text-sm text-muted">Reconnecting…</span>}
                <Elapsed run={run} status={status} />
                {usage && <span>{formatTokens(usage.inputTokens + usage.outputTokens)} tokens</span>}
                {cost !== undefined && <span>{formatCost(cost)}</span>}
                {run.prUrl && (
                  <a
                    className="text-link inline-flex items-center gap-1"
                    href={run.prUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Pull request <ExternalLink size={14} />
                  </a>
                )}
              </div>
              <div className="run-actions">
                {canCancel && !cancel.isSuccess && !confirming && (
                  <Button size="sm" variant="danger" onClick={() => setConfirming(true)}>
                    Cancel run
                  </Button>
                )}
                {cancel.isSuccess && (
                  <p className="text-sm text-muted" role="status">
                    Cancelling
                  </p>
                )}
                {terminal && (
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => retry.mutate()}
                    disabled={retry.isPending}
                  >
                    {retry.isPending ? "Retrying…" : "Retry"}
                  </button>
                )}
                {terminal && <TryAnotherModel taskId={run.taskId} used={task.data?.models ?? []} />}
              </div>
            </div>
            {canCancel && confirming && (
              <div className="panel flex flex-wrap items-center gap-3">
                <p>Stop this agent? It won't open a pull request.</p>
                <Button size="sm" onClick={() => setConfirming(false)} disabled={cancel.isPending}>
                  Keep running
                </Button>
                <Button size="sm" variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending}>
                  {cancel.isPending ? "Cancelling…" : "Cancel run"}
                </Button>
              </div>
            )}
            {(cancel.isError || retry.isError) && (
              <p role="alert">
                {requestMessage(cancel.error ?? retry.error, "Could not update the run. Try again.")}
              </p>
            )}
          </header>

          <div className="run-layout">
            <section className="chat" aria-label="Run transcript">
              {task.data?.prompt && <div className="bubble user">{task.data.prompt}</div>}
              <Transcript items={stream.items} drafts={stream.drafts} status={status} ended={stream.ended} />
            </section>
            <aside className="side-panel">
              <div className="tabs" role="tablist" aria-label="Run details">
                {(["changes", "pull-request", "details"] as const).map((value) => (
                  <button
                    type="button"
                    key={value}
                    role="tab"
                    aria-selected={sideTab === value}
                    onClick={() => setSideTab(value)}
                  >
                    {value === "pull-request" ? "Pull request" : value === "changes" ? "Changes" : "Details"}
                  </button>
                ))}
              </div>
              <div className="side-content">
                {sideTab === "changes" && <DiffView runId={runId} status={status} />}
                {sideTab === "pull-request" && (
                  <div className="grid gap-3">
                    {run.prUrl ? (
                      <a className="btn primary" href={run.prUrl} target="_blank" rel="noreferrer">
                        Open pull request <ExternalLink size={14} />
                      </a>
                    ) : (
                      <Empty>
                        {terminal
                          ? "This run did not open a pull request."
                          : "The pull request appears when the run finishes."}
                      </Empty>
                    )}
                    {run.resultBranch && (
                      <p className="break-anywhere text-muted">
                        Branch <code>{run.resultBranch}</code>
                      </p>
                    )}
                  </div>
                )}
                {sideTab === "details" && (
                  <RunDetails
                    run={run}
                    usage={usage}
                    cost={cost}
                    modelLabel={model?.label ?? "Default"}
                    traceUrl={traceUrl}
                  />
                )}
              </div>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

export function RunPage() {
  const { runId = "" } = useParams();
  return <RunDetail key={runId} runId={runId} />;
}

import type { RunStatus, RunView } from "@ca/contracts";
import { costUsd, isTerminal } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, GitPullRequestDraft, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  cancelRun,
  getModels,
  getPublicConfig,
  getRun,
  getTask,
  isApiStatus,
  requestMessage,
  retryTask,
} from "../api";
import { Page } from "../components/Page";
import {
  firstLine,
  formatCost,
  formatDuration,
  formatTokens,
  pullRequestNumber,
  relativeTime,
} from "../format";
import { modelLabel } from "../models";
import { DiffView, useDiff } from "../run/DiffView";
import { RunDetails, safeTraceUrl } from "../run/RunDetails";
import { RunTimeline } from "../run/RunTimeline";
import { Transcript, type TranscriptHandle } from "../run/Transcript";
import type { StreamState } from "../stream/reducer";
import { resolveStatus } from "../stream/reducer";
import { useRunStream } from "../stream/useRunStream";
import { Button, buttonClass } from "../ui/Button";
import { Empty } from "../ui/Empty";
import { Status } from "../ui/Status";
import { Tabs } from "../ui/Tabs";
import { useNow } from "../useNow";

function Elapsed({ run, status }: { run: RunView; status: RunStatus }) {
  const now = useNow(Boolean(run.startedAt && !run.finishedAt && !isTerminal(status)));
  if (!run.startedAt) return "–";
  return formatDuration((run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt));
}

/** Metering is written behind the event stream, so show whichever of the two is ahead until the run ends. */
function currentUsage(run: RunView, stream: StreamState, terminal: boolean) {
  if (terminal) return run;
  const { usage } = stream;
  return {
    inputTokens: Math.max(run.inputTokens, usage.inputTokens),
    outputTokens: Math.max(run.outputTokens, usage.outputTokens),
    cacheReadTokens: Math.max(run.cacheReadTokens, usage.cacheReadTokens),
    cacheWriteTokens: Math.max(run.cacheWriteTokens, usage.cacheWriteTokens),
  };
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="truncate text-sm tabular-nums">{children}</dd>
    </div>
  );
}

function CancelControl({ runId, onStale }: { runId: string; onStale: () => void }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const cancel = useMutation({
    mutationFn: () => cancelRun(runId),
    onSuccess: ({ status }) => {
      queryClient.setQueryData<RunView>(["run", runId], (value) => value && { ...value, status });
    },
    onError: (error) => {
      if (isApiStatus(error, 409)) onStale();
    },
  });
  if (cancel.isSuccess) return null;
  if (!confirming) {
    return (
      <Button variant="danger" onClick={() => setConfirming(true)}>
        Cancel run
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {cancel.isError ? (
        <span role="alert" className="text-bad">
          {requestMessage(cancel.error, "Could not cancel the run. Try again.")}
        </span>
      ) : (
        <span className="text-muted">Its work will be discarded.</span>
      )}
      <Button onClick={() => setConfirming(false)} disabled={cancel.isPending}>
        Keep running
      </Button>
      <Button variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending}>
        {cancel.isPending ? "Cancelling…" : "Cancel run"}
      </Button>
    </div>
  );
}

function RetryControl({ run }: { run: RunView }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const [chosen, setChosen] = useState<string | null>(null);
  const items = models.data?.items ?? [];
  const previous = run.model ?? models.data?.configuredDefault;
  // The previous model may have been removed from the deployment's allowlist since.
  const model = chosen ?? items.find(({ id }) => id === previous)?.id ?? items[0]?.id;
  const retry = useMutation({
    mutationFn: () => retryTask(run.taskId, model ? { model } : {}),
    onSuccess: ({ runId }) => {
      void queryClient.invalidateQueries({ queryKey: ["task", run.taskId] });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["shell-tasks"] });
      void navigate(`/runs/${runId}`);
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      {retry.isError && (
        <span role="alert" className="text-sm text-bad">
          {requestMessage(retry.error, "Could not retry the task. Try again.")}
        </span>
      )}
      <div className="flex">
        {items.length > 1 && (
          <select
            className="select h-8 max-w-48 rounded-l-md border border-r-0 border-line-strong bg-canvas pl-3 text-sm hover:bg-hover"
            aria-label="Model for the next attempt"
            value={model}
            disabled={retry.isPending}
            onChange={(event) => setChosen(event.target.value)}
          >
            {items.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        )}
        <Button
          className={items.length > 1 ? "rounded-l-none" : undefined}
          onClick={() => retry.mutate()}
          loading={retry.isPending}
        >
          <RotateCw size={14} aria-hidden="true" />
          {retry.isPending ? "Retrying…" : "Retry"}
        </Button>
      </div>
    </div>
  );
}

function Attempts({ runs, current }: { runs: RunView[]; current: string }) {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  if (runs.length < 2) return null;
  return (
    <nav aria-label="Attempts" className="flex flex-wrap gap-2">
      {runs.map((run) => (
        <Link
          key={run.id}
          to={`/runs/${run.id}`}
          aria-current={run.id === current ? "page" : undefined}
          className={buttonClass(
            "secondary",
            "border-line text-muted aria-[current=page]:border-ink aria-[current=page]:text-ink",
          )}
        >
          <Status status={run.status} iconOnly />
          Attempt {run.attempt}
          <span className="font-normal text-muted">{modelLabel(models.data, run.model)}</span>
        </Link>
      ))}
    </nav>
  );
}

type SideTab = "changes" | "details";

function RunDetail({ runId }: { runId: string }) {
  const queryClient = useQueryClient();
  const [sideTab, setSideTab] = useState<SideTab>("changes");
  const transcript = useRef<TranscriptHandle>(null);
  const stream = useRunStream(runId);
  const runQuery = useQuery({ queryKey: ["run", runId], queryFn: ({ signal }) => getRun(runId, signal) });
  const run = runQuery.data;
  const taskId = run?.taskId;
  const task = useQuery({
    queryKey: ["task", taskId],
    queryFn: ({ signal }) => getTask(taskId ?? "", signal),
    enabled: taskId !== undefined,
    // This page streams only its own run, so poll while another attempt is active.
    refetchInterval: (query) =>
      query.state.data?.runs.some(({ id, status }) => id !== runId && !isTerminal(status)) ? 3_000 : false,
  });
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const publicConfig = useQuery({
    queryKey: ["public-config"],
    queryFn: ({ signal }) => getPublicConfig(signal),
  });

  useEffect(() => {
    if (!stream.status && !stream.ended) return;
    void queryClient.invalidateQueries({ queryKey: ["run", runId] });
    // The task lists every attempt, including one queued automatically when this run failed.
    if (taskId) void queryClient.invalidateQueries({ queryKey: ["task", taskId] });
    if (stream.ended) {
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["shell-tasks"] });
    }
  }, [queryClient, runId, stream.status, stream.ended, taskId]);

  const status = resolveStatus(stream.status, run?.status);
  const terminal = status !== undefined && isTerminal(status);
  const diff = useDiff(runId, status);
  const title = task.data ? firstLine(task.data.prompt) : "Run";
  const bar = (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-muted">
      <Link className="hover:text-ink" to="/">
        Tasks
      </Link>
      <ChevronRight size={14} className="shrink-0" aria-hidden="true" />
      <span className="truncate text-ink">{title}</span>
    </nav>
  );

  if (!run || !status || task.isPending) {
    return (
      <Page title="Run" bar={bar}>
        {runQuery.isError ? (
          <Empty action={<Button onClick={() => void runQuery.refetch()}>Try again</Button>}>
            <span role="alert">{requestMessage(runQuery.error, "Could not load the run.")}</span>
          </Empty>
        ) : (
          <Empty>
            <span role="status">Loading run…</span>
          </Empty>
        )}
      </Page>
    );
  }

  const usage = currentUsage(run, stream, terminal);
  const cost = terminal
    ? run.costUsd
    : Math.max(run.costUsd, costUsd(usage, run.model, models.data?.configuredDefault));
  const label = modelLabel(models.data, run.model);
  const attempts = task.data?.runs ?? [];
  const newer = attempts.find(({ attempt, status: other }) => attempt > run.attempt && !isTerminal(other));
  const canRetry =
    terminal && task.data && attempts.every(({ id, status: s }) => id === run.id || isTerminal(s));
  const prompt = task.data?.prompt;
  const changedFiles = diff.data?.length;

  return (
    <Page title={title} bar={bar}>
      <div className="grid gap-5">
        <header className="grid gap-4">
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <h1 className="line-clamp-2 max-w-[60ch] min-w-0 flex-1 basis-80 text-xl wrap-anywhere">
              {title}
            </h1>
            <div className="flex flex-wrap items-center gap-2">
              {(status === "QUEUED" || status === "PROVISIONING" || status === "RUNNING") && (
                <CancelControl runId={runId} onStale={() => void runQuery.refetch()} />
              )}
              {canRetry && <RetryControl run={run} />}
              {run.prUrl && (
                <a className={buttonClass("primary")} href={run.prUrl} target="_blank" rel="noreferrer">
                  <GitPullRequestDraft size={14} aria-hidden="true" />
                  Open pull request {pullRequestNumber(run.prUrl)}
                </a>
              )}
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-x-8 gap-y-3 sm:flex sm:flex-wrap">
            <Fact label="Status">
              <span role="status" className="flex items-center gap-2">
                <Status status={status} />
                {stream.reconnecting && !stream.ended && <span className="text-muted">Reconnecting…</span>}
              </span>
            </Fact>
            {task.data && (
              <>
                <Fact label="Repository">{task.data.repo}</Fact>
                <Fact label="Base branch">
                  <code>{task.data.baseBranch}</code>
                </Fact>
              </>
            )}
            <Fact label="Model">{label}</Fact>
            <Fact label="Time">
              <Elapsed run={run} status={status} />
            </Fact>
            <Fact label="Tokens">{formatTokens(usage.inputTokens + usage.outputTokens)}</Fact>
            <Fact label="Cost">{formatCost(cost)}</Fact>
            <Fact label="Created">{relativeTime(run.createdAt)}</Fact>
          </dl>
          <Attempts runs={attempts} current={run.id} />
          {run.errorMessage && (
            <div className="flex gap-2 rounded-lg border border-bad/40 px-4 py-3 text-sm">
              <CircleAlert size={15} className="mt-0.5 shrink-0 text-bad" aria-hidden="true" />
              <p className="min-w-0 wrap-anywhere">
                {run.errorMessage}
                {newer && (
                  <>
                    {" "}
                    <Link className="font-medium underline underline-offset-4" to={`/runs/${newer.id}`}>
                      Go to attempt {newer.attempt}
                    </Link>
                  </>
                )}
              </p>
            </div>
          )}
        </header>

        <RunTimeline
          run={run}
          status={status}
          items={stream.items}
          onSelect={(item) => transcript.current?.reveal(item)}
        />

        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <section className="min-w-0 overflow-hidden rounded-lg border" aria-labelledby="transcript-title">
            <h2 id="transcript-title" className="flex h-10 items-center border-b px-4 text-sm font-medium">
              Transcript
            </h2>
            {prompt && (prompt.trim() !== title || title.length > 120) && (
              <p className="max-h-40 overflow-auto border-b bg-sunken px-4 py-3 text-sm wrap-anywhere whitespace-pre-wrap">
                {prompt}
              </p>
            )}
            <Transcript
              ref={transcript}
              items={stream.items}
              drafts={stream.drafts}
              status={status}
              ended={stream.ended}
            />
          </section>
          <section className="min-w-0 overflow-hidden rounded-lg border" aria-label="Result">
            <Tabs<SideTab>
              label="Result"
              tabs={[
                { value: "changes", label: changedFiles ? `Changes (${changedFiles})` : "Changes" },
                { value: "details", label: "Details" },
              ]}
              value={sideTab}
              onChange={setSideTab}
            >
              {(tab) =>
                tab === "changes" ? (
                  <DiffView diff={diff} terminal={terminal} />
                ) : (
                  <RunDetails
                    run={run}
                    usage={usage}
                    cost={cost}
                    modelLabel={label}
                    traceUrl={
                      run.traceId ? safeTraceUrl(publicConfig.data?.traceUrlTemplate, run.traceId) : null
                    }
                  />
                )
              }
            </Tabs>
          </section>
        </div>
      </div>
    </Page>
  );
}

export function RunPage() {
  const { runId = "" } = useParams();
  return <RunDetail key={runId} runId={runId} />;
}

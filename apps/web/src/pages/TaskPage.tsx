import type { CatalogModel, RunEvent, RunView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useRef } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { getModels, getTask, requestMessage, retryRun } from "../api";
import { LaneLegend, Lanes } from "../components/Lanes";
import { formatCost, formatDuration, relativeTime } from "../format";
import { classifyToolActivity } from "../lanes/classify";
import { modelById } from "../lanes/model";
import { useTaskStream } from "../stream/useTaskStream";
import { Empty } from "../ui/Empty";

function duration(run: RunView) {
  if (!run.startedAt) return null;
  return (run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.startedAt);
}

function successful(run: RunView) {
  return Boolean(run.prUrl && run.status === "SUCCEEDED");
}

function testState(events: RunEvent[] | undefined) {
  const kinds = classifyToolActivity(events ?? []).map((item) => item.kind);
  const latest = [...kinds].reverse().find((kind) => kind === "tests-pass" || kind === "tests-fail");
  if (latest === "tests-fail") return "failed";
  if (latest === "tests-pass") return "passed";
  return "not run";
}

function ResultCard({
  run,
  model,
  events,
  fastest,
  cheapest,
  onRetried,
}: {
  run: RunView;
  model: CatalogModel | undefined;
  events: RunEvent[] | undefined;
  fastest: boolean;
  cheapest: boolean;
  onRetried: () => void;
}) {
  const navigate = useNavigate();
  const retry = useMutation({
    mutationFn: () => retryRun(run.id),
    onSuccess: ({ runId }) => {
      onRetried();
      void navigate(`/runs/${runId}`);
    },
  });
  const time = duration(run);
  const done = events?.find((event) => event.type === "done");
  const files =
    done?.type === "done"
      ? `${new Set(done.payload.changedFiles).size} file${done.payload.changedFiles.length === 1 ? "" : "s"}`
      : "—";
  return (
    <article
      className={`result-card${fastest || cheapest ? " best" : ""}`}
      style={{ "--c": model?.hue ?? "#475467" } as CSSProperties}
    >
      <div className="result-title">
        <b>{model?.label ?? run.model ?? "Default model"}</b>
        <span className="badge">
          {[fastest ? "Fastest" : null, cheapest ? "Cheapest" : null].filter(Boolean).join(" · ") ||
            run.status.toLowerCase().replaceAll("_", " ")}
        </span>
      </div>
      <p className="text-muted break-anywhere">
        {run.errorMessage ??
          (run.prUrl
            ? "Draft pull request opened"
            : isTerminal(run.status)
              ? "Finished without a pull request"
              : "Still working")}
      </p>
      <dl>
        <div>
          <dt>Time</dt>
          <dd>{time === null ? "—" : formatDuration(time)}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>{formatCost(run.costUsd)}</dd>
        </div>
        <div>
          <dt>Tests</dt>
          <dd>{testState(events)}</dd>
        </div>
        <div>
          <dt>Changed files</dt>
          <dd>{files}</dd>
        </div>
      </dl>
      <div className="result-actions">
        <Link className="btn sm" to={`/runs/${run.id}`}>
          View run
        </Link>
        {run.prUrl && (
          <a className="btn sm primary" href={run.prUrl} target="_blank" rel="noreferrer">
            Open PR <ExternalLink size={13} />
          </a>
        )}
        {!run.prUrl && isTerminal(run.status) && (
          <button className="btn sm" type="button" onClick={() => retry.mutate()} disabled={retry.isPending}>
            {retry.isPending ? "Retrying…" : "Retry"}
          </button>
        )}
      </div>
      {retry.isError && <p role="alert">{requestMessage(retry.error, "Could not retry this run.")}</p>}
    </article>
  );
}

export function TaskPage() {
  const { taskId = "" } = useParams();
  const queryClient = useQueryClient();
  const taskKey = ["task", taskId];
  const task = useQuery({
    queryKey: taskKey,
    queryFn: ({ signal }) => getTask(taskId, signal),
    refetchInterval: ({ state }) =>
      state.data?.runs.some(({ status }) => !isTerminal(status)) ? 5_000 : false,
  });
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const stream = useTaskStream(taskId, task.data !== undefined);
  const statusRefreshAttempts = useRef(new Map<string, number>());
  const statusRefreshes = useRef(new Set<string>());
  useEffect(() => {
    const current = task.data?.runs ?? [];
    for (const [runId, status] of Object.entries(stream.statuses)) {
      const key = `${runId}:${status}`;
      const cached = current.find((run) => run.id === runId);
      const stale = !cached || (isTerminal(status) && !cached.finishedAt);
      if (!stale || statusRefreshes.current.has(key) || (statusRefreshAttempts.current.get(key) ?? 0) >= 2)
        continue;
      statusRefreshAttempts.current.set(key, (statusRefreshAttempts.current.get(key) ?? 0) + 1);
      statusRefreshes.current.add(key);
      void task.refetch().finally(() => statusRefreshes.current.delete(key));
    }
  }, [stream.statuses, task]);
  const runs = task.data?.runs ?? [];
  const successes = runs.filter(successful);
  const fastestId = successes.toSorted((a, b) => (duration(a) ?? Infinity) - (duration(b) ?? Infinity))[0]
    ?.id;
  const cheapestId = successes.toSorted((a, b) => a.costUsd - b.costUsd)[0]?.id;

  return (
    <div className="task-page">
      <Link className="back-link" to="/">
        <ArrowLeft size={15} /> Home
      </Link>
      {task.isPending && (
        <Empty>
          <span role="status">Loading task…</span>
        </Empty>
      )}
      {task.isError && (
        <Empty>
          <span role="alert">{requestMessage(task.error, "Could not load the task.")}</span>
        </Empty>
      )}
      {task.data && (
        <>
          <header className="task-hero">
            <div className="eyebrow">Task comparison</div>
            <h1>{task.data.prompt}</h1>
            <div className="meta">
              {task.data.repo} · base {task.data.baseBranch} · started {relativeTime(task.data.createdAt)}
            </div>
          </header>
          <section className="section" aria-labelledby="lanes-title">
            <div className="section-head">
              <div>
                <h2 id="lanes-title">Agent lanes</h2>
                <p>Shared time axis with tool activity</p>
              </div>
              <LaneLegend />
            </div>
            <Lanes
              runs={runs}
              models={models.data?.items ?? []}
              eventsByRun={stream.eventsByRun}
              statuses={stream.statuses}
            />
          </section>
          <section className="section" aria-labelledby="compare-title">
            <div className="section-head">
              <div>
                <h2 id="compare-title">Compare results</h2>
                <p>Fastest and cheapest successful outcomes are marked</p>
              </div>
            </div>
            <div className="compare">
              {runs.map((run) => (
                <ResultCard
                  key={run.id}
                  run={run}
                  model={modelById(models.data?.items, run.model)}
                  events={stream.eventsByRun[run.id]}
                  fastest={run.id === fastestId}
                  cheapest={run.id === cheapestId}
                  onRetried={() => {
                    void queryClient.invalidateQueries({ queryKey: taskKey });
                    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
                  }}
                />
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

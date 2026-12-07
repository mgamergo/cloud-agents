import type { CatalogModel, TaskView } from "@ca/contracts";
import { isTerminal } from "@ca/contracts";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, GitCompare, XCircle } from "lucide-react";
import type { CSSProperties, FormEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { createTask, getModels, getRepos, getTasks, requestMessage } from "../api";
import { Lanes } from "../components/Lanes";
import { ModelPicker } from "../components/ModelPicker";
import { formatCost, relativeTime } from "../format";
import { modelById } from "../lanes/model";
import { useDashboardStream } from "../stream/useDashboardStream";
import { useTaskStream } from "../stream/useTaskStream";
import { Empty } from "../ui/Empty";

export { endSession } from "../components/AppShell";

const suggestions = [
  "Fix the failing test",
  "Add tests for an edge case",
  "Make an error message clearer",
  "Move duplicated code into a helper",
];

function firstLine(prompt: string) {
  return prompt.split(/\r?\n/, 1)[0];
}

function auraHues(selected: string[], models: CatalogModel[] | undefined) {
  const hues = selected.map((id) => models?.find((model) => model.id === id)?.hue).filter(Boolean);
  return {
    "--glow-a": hues[0] ?? "#7c5cff",
    "--glow-b": hues[1] ?? hues[0] ?? "#12b886",
  } as CSSProperties;
}

function Composer({ prompt, setPrompt }: { prompt: string; setPrompt: (prompt: string) => void }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const repos = useQuery({ queryKey: ["repos"], queryFn: ({ signal }) => getRepos(signal) });
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const firstRepo = repos.data?.items[0];
  const [repo, setRepo] = useState(params.get("repo") ?? "");
  const [branch, setBranch] = useState("");
  const [selected, setSelected] = useState<string[] | null>(null);
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);
  const effectiveRepo = repo || firstRepo?.fullName || "";
  const effectiveBranch =
    branch || repos.data?.items.find((item) => item.fullName === effectiveRepo)?.defaultBranch || "";
  const defaultModel = models.data?.items.find((model) => model.isDefault) ?? models.data?.items[0];
  const effectiveModels = selected ?? (defaultModel ? [defaultModel.id] : []);
  const requestedRepo = params.get("repo");
  const appliedRepo = useRef(requestedRepo);
  useEffect(() => {
    if (!requestedRepo || requestedRepo === appliedRepo.current) return;
    const match = repos.data?.items.find((item) => item.fullName === requestedRepo);
    if (!match) return;
    appliedRepo.current = requestedRepo;
    setRepo(match.fullName);
    setBranch(match.defaultBranch);
  }, [requestedRepo, repos.data]);

  const start = useMutation({
    mutationFn: () =>
      createTask(
        { repo: effectiveRepo, baseBranch: effectiveBranch, prompt: prompt.trim(), models: effectiveModels },
        submission.current?.key ?? crypto.randomUUID(),
      ),
    onSuccess: ({ taskId }) => {
      submission.current = null;
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["shell-tasks"] });
      void navigate(`/tasks/${taskId}`);
    },
  });

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!start.isPending && prompt.trim() && effectiveRepo && effectiveBranch && effectiveModels.length) {
      const fingerprint = JSON.stringify([effectiveRepo, effectiveBranch, prompt.trim(), effectiveModels]);
      if (submission.current?.fingerprint !== fingerprint) {
        submission.current = { fingerprint, key: crypto.randomUUID() };
      }
      start.mutate();
    }
  }

  const ready = Boolean(prompt.trim() && effectiveRepo && effectiveBranch && effectiveModels.length);
  return (
    <form className="composer" style={auraHues(effectiveModels, models.data?.items)} onSubmit={submit}>
      <div className="composer-inner">
        <textarea
          aria-label="Task prompt"
          placeholder="Describe the change, for example: fix the failing test in src/math.js"
          value={prompt}
          maxLength={20_000}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") submit();
          }}
        />
        <div className="composer-controls">
          <label className="control">
            <span>Repository</span>
            <select
              value={effectiveRepo}
              disabled={repos.isPending || repos.isError || start.isPending}
              onChange={(event) => {
                setRepo(event.target.value);
                setBranch(
                  repos.data?.items.find((item) => item.fullName === event.target.value)?.defaultBranch ?? "",
                );
              }}
            >
              {!firstRepo && <option value="">No repositories</option>}
              {repos.data?.items.map((item) => (
                <option key={item.fullName} value={item.fullName}>
                  {item.fullName}
                </option>
              ))}
            </select>
          </label>
          <label className="control">
            <span>Branch</span>
            <input
              value={effectiveBranch}
              maxLength={200}
              onChange={(event) => setBranch(event.target.value)}
              disabled={start.isPending}
            />
          </label>
          <ModelPicker
            models={models.data?.items ?? []}
            selected={effectiveModels}
            onChange={setSelected}
            disabled={models.isPending || start.isPending}
          />
          <div className="launch">
            <button className="btn primary" type="submit" disabled={!ready || start.isPending}>
              {start.isPending
                ? "Starting…"
                : effectiveModels.length > 1
                  ? `Start ${effectiveModels.length} agents`
                  : "Start agent"}{" "}
              <ArrowRight size={15} />
            </button>
            <small>⌘/Ctrl + Enter</small>
          </div>
        </div>
      </div>
      {(repos.isError || models.isError || start.isError) && (
        <p role="alert">
          {requestMessage(repos.error ?? models.error ?? start.error, "The task didn't start. Try again.")}
        </p>
      )}
    </form>
  );
}

function LiveTaskLanes({ task }: { task: TaskView }) {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const stream = useTaskStream(
    task.id,
    task.runs.some((run) => !isTerminal(run.status)),
  );
  return (
    <Lanes
      runs={task.runs}
      models={models.data?.items ?? []}
      eventsByRun={stream.eventsByRun}
      statuses={stream.statuses}
      defaultModel={models.data?.configuredDefault}
    />
  );
}

function taskOutcome(task: TaskView): { label: string; icon: "pr" | "failed" | null } {
  const total = task.runs.length;
  const opened = task.runs.filter((run) => run.prUrl).length;
  if (task.runs.some((run) => !isTerminal(run.status))) return { label: "Running", icon: null };
  if (opened === total) {
    return { label: total === 1 ? "Pull request ready" : `${total} pull requests ready`, icon: "pr" };
  }
  if (opened > 0) return { label: `${opened} of ${total} opened a pull request`, icon: "pr" };
  if (task.runs.every((run) => run.status === "CANCELLED")) return { label: "Cancelled", icon: null };
  if (task.runs.some((run) => run.status === "SUCCEEDED")) return { label: "No pull request", icon: null };
  return { label: "Failed", icon: "failed" };
}

function RecentRow({ task }: { task: TaskView }) {
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const outcome = taskOutcome(task);
  return (
    <Link className="recent-row" to={`/tasks/${task.id}`}>
      <div>
        <div className="recent-title">
          <span className="dots" role="img" aria-label="Models used">
            {task.models.map((id) => {
              const model = modelById(models.data?.items, id);
              return (
                <i
                  className="dot"
                  title={model?.label ?? id ?? "Default"}
                  style={{ "--c": model?.hue ?? "#475467" } as CSSProperties}
                  key={id ?? "default"}
                />
              );
            })}
          </span>
          <span>{firstLine(task.prompt)}</span>
        </div>
        <div className="recent-meta">
          {task.repo}, {relativeTime(task.createdAt)},{" "}
          {formatCost(task.runs.reduce((sum, run) => sum + run.costUsd, 0))}
        </div>
      </div>
      <div className="recent-actions">
        {outcome.icon === "pr" && <GitCompare size={15} aria-hidden="true" />}
        {outcome.icon === "failed" && <XCircle size={15} aria-hidden="true" />}
        <div>{outcome.label}</div>
      </div>
    </Link>
  );
}

export function DashboardContent() {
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
  const active = items.filter((task) => task.runs.some((run) => !isTerminal(run.status)));

  return (
    <div className="home">
      <section className="hero">
        <h1>Hand off a coding task. Get back a draft pull request.</h1>
        <p>
          An agent clones your repository into its own sandbox, makes the change, and runs your tests while
          you watch. When it's done, it opens a draft pull request for you to review.
        </p>
        <Composer prompt={prompt} setPrompt={setPrompt} />
        <fieldset className="chips">
          <legend className="sr-only">Prompt suggestions</legend>
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="chip"
              onClick={() => setPrompt((value) => (value.trim() ? `${value}\n${suggestion}` : suggestion))}
            >
              {suggestion}
            </button>
          ))}
        </fieldset>
      </section>

      {active.length > 0 && (
        <section className="section" aria-labelledby="running-title">
          <div className="section-head">
            <div>
              <h2 id="running-title">In progress</h2>
            </div>
          </div>
          {active.slice(0, 3).map((task) => (
            <div key={task.id}>
              <Link className="text-link" to={`/tasks/${task.id}`}>
                {firstLine(task.prompt)}
              </Link>
              <LiveTaskLanes task={task} />
            </div>
          ))}
        </section>
      )}

      <section className="section" id="tasks" aria-labelledby="recent-title">
        <div className="section-head">
          <div>
            <h2 id="recent-title">Recent tasks</h2>
          </div>
        </div>
        {tasks.isPending && (
          <Empty>
            <span role="status">Loading tasks…</span>
          </Empty>
        )}
        {tasks.isError && (
          <Empty>
            <span role="alert">{requestMessage(tasks.error, "Could not load tasks.")}</span>
          </Empty>
        )}
        {tasks.data && items.length === 0 && (
          <Empty>No tasks yet. Describe a change above to start one.</Empty>
        )}
        {items.length > 0 && (
          <div className="panel recent-list">
            {items.map((task) => (
              <RecentRow key={task.id} task={task} />
            ))}
          </div>
        )}
        {tasks.hasNextPage && (
          <button
            type="button"
            className="btn"
            onClick={() => void tasks.fetchNextPage()}
            disabled={tasks.isFetching}
          >
            {tasks.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        )}
      </section>
    </div>
  );
}

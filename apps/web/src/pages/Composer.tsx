import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, FolderGit2, GitBranch } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { createTask, getModels, getRepos, requestMessage } from "../api";
import { priceHint } from "../models";
import { Button } from "../ui/Button";

const controlClass = "h-8 min-w-0 rounded-md bg-transparent text-sm transition-colors hover:bg-hover";

function Control({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is always passed as children.
    <label className="relative flex min-w-0 items-center text-muted" title={label}>
      <span className="pointer-events-none absolute left-2">{icon}</span>
      <span className="sr-only">{label}</span>
      {children}
    </label>
  );
}

export function Composer({
  repo: requestedRepo,
  prompt,
  onPromptChange,
}: {
  repo: string | null;
  prompt: string;
  onPromptChange: (prompt: string) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const repos = useQuery({ queryKey: ["repos"], queryFn: ({ signal }) => getRepos(signal) });
  const models = useQuery({ queryKey: ["models"], queryFn: ({ signal }) => getModels(signal) });
  const [chosenRepo, setChosenRepo] = useState(requestedRepo);
  const [chosenBranch, setChosenBranch] = useState<string | null>(null);
  const [chosenModel, setChosenModel] = useState<string | null>(null);
  const submission = useRef<{ fingerprint: string; key: string } | null>(null);

  const repoItems = repos.data?.items ?? [];
  const repo = repoItems.find(({ fullName }) => fullName === chosenRepo) ?? repoItems[0];
  const branch = chosenBranch ?? repo?.defaultBranch ?? "";
  const modelItems = models.data?.items ?? [];
  const model = chosenModel ?? modelItems.find(({ isDefault }) => isDefault)?.id ?? modelItems[0]?.id;

  // biome-ignore lint/correctness/useExhaustiveDependencies: location.key refocuses on every "New task".
  useEffect(() => {
    if (location.hash === "#new") textarea.current?.focus();
  }, [location.hash, location.key]);

  const start = useMutation({
    mutationFn: ({ key, body }: { key: string; body: Parameters<typeof createTask>[0] }) =>
      createTask(body, key),
    onSuccess: ({ runId }) => {
      submission.current = null;
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["shell-tasks"] });
      void navigate(`/runs/${runId}`);
    },
  });
  const ready = Boolean(prompt.trim() && repo && branch.trim() && model) && !start.isPending;

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!ready || !repo) return;
    const body = { repo: repo.fullName, baseBranch: branch.trim(), prompt: prompt.trim(), model };
    // Resubmitting the same task after a lost response reuses its key, so it can't start twice.
    const fingerprint = JSON.stringify(body);
    if (submission.current?.fingerprint !== fingerprint) {
      submission.current = { fingerprint, key: crypto.randomUUID() };
    }
    start.mutate({ key: submission.current.key, body });
  }

  const error = repos.error ?? models.error ?? start.error;
  return (
    <form className="grid gap-2" onSubmit={submit}>
      <label className="text-lg font-semibold tracking-tight" htmlFor="new">
        What should the agent change?
      </label>
      <div className="rounded-lg border border-line-strong transition-shadow focus-within:border-muted focus-within:shadow-[0_0_0_3px_var(--hover)]">
        <textarea
          id="new"
          ref={textarea}
          className="block field-sizing-content max-h-80 min-h-24 w-full resize-none bg-transparent px-4 py-3 outline-none"
          placeholder="Fix the failing test in src/math.js"
          value={prompt}
          maxLength={20_000}
          onChange={(event) => onPromptChange(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") submit(event);
          }}
        />
        <div className="flex flex-wrap items-center gap-1 border-t p-2">
          <Control label="Repository" icon={<FolderGit2 size={14} />}>
            <select
              className={`select pl-7 ${controlClass}`}
              value={repo?.fullName ?? ""}
              disabled={!repo || start.isPending}
              onChange={(event) => {
                setChosenRepo(event.target.value);
                setChosenBranch(null);
              }}
            >
              {!repo && <option value="">{repos.isPending ? "Loading…" : "No repositories"}</option>}
              {repoItems.map(({ fullName }) => (
                <option key={fullName} value={fullName}>
                  {fullName}
                </option>
              ))}
            </select>
          </Control>
          <Control label="Base branch" icon={<GitBranch size={14} />}>
            <input
              className={`field-sizing-content max-w-48 min-w-20 pr-2 pb-0.5 pl-7 ${controlClass}`}
              value={branch}
              maxLength={200}
              spellCheck={false}
              disabled={start.isPending}
              onChange={(event) => setChosenBranch(event.target.value)}
            />
          </Control>
          <Control label="Model" icon={<Cpu size={14} />}>
            <select
              className={`select pl-7 ${controlClass}`}
              value={model ?? ""}
              disabled={!model || start.isPending}
              onChange={(event) => setChosenModel(event.target.value)}
            >
              {!model && <option value="">{models.isPending ? "Loading…" : "No models"}</option>}
              {modelItems.map((item) => (
                <option key={item.id} value={item.id} data-hint={priceHint(item)}>
                  {item.label}
                </option>
              ))}
            </select>
          </Control>
          <Button
            className="ml-auto"
            variant="primary"
            type="submit"
            disabled={!ready}
            loading={start.isPending}
            title="Ctrl or ⌘ + Enter"
          >
            {start.isPending ? "Starting…" : "Start task"}
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-bad">
          {requestMessage(error, "The task didn't start. Try again.")}
        </p>
      )}
    </form>
  );
}

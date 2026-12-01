import { CreateTaskBody } from "@ca/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiRequestError, createTask, getRepos, requestMessage } from "../api";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Sheet } from "../ui/Sheet";

type TaskDraft = { key: string; repo: string; baseBranch: string; prompt: string };

export function NewTaskSheet({
  draft,
  open,
  onChange,
  onClose,
  onSuccess,
}: {
  draft: TaskDraft | null;
  open: boolean;
  onChange: (draft: TaskDraft) => void;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [validationError, setValidationError] = useState<string>();
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);
  const repos = useQuery({
    queryKey: ["repos"],
    queryFn: ({ signal }) => getRepos(signal),
    enabled: open,
  });
  const start = useMutation({
    mutationFn: (body: TaskDraft) => createTask(body, body.key),
    onSuccess: ({ runId }) => {
      setAwaitingConfirmation(false);
      onSuccess();
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      void navigate(`/runs/${runId}`);
    },
    onError: (error) => {
      if (!(error instanceof ApiRequestError) || error.status === 408 || error.status >= 500) {
        // The server may have accepted this key. Keep its submitted fields available for replay.
        setAwaitingConfirmation(true);
      }
    },
  });
  const fieldsLocked = awaitingConfirmation || start.isPending;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || start.isPending) return;
    const input = CreateTaskBody.safeParse(draft);
    if (!input.success) {
      const issue = input.error.issues[0];
      setValidationError(
        issue?.path[0] === "baseBranch" ? "Enter a valid base branch." : "Complete every field.",
      );
      return;
    }
    setValidationError(undefined);
    start.mutate({ ...input.data, key: draft.key });
  }

  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!start.isPending) onClose();
      }}
      title="New task"
    >
      {draft && (
        <form className="mt-6 grid gap-6" onSubmit={submit}>
          <Field id="task-repo" label="Repository">
            <select
              id="task-repo"
              required
              value={draft.repo}
              disabled={repos.isPending || repos.isError || fieldsLocked}
              onChange={(event) => {
                const repo = repos.data?.items.find((entry) => entry.fullName === event.target.value);
                onChange({ ...draft, repo: repo?.fullName ?? "", baseBranch: repo?.defaultBranch ?? "" });
              }}
            >
              <option value="">{repos.isPending ? "Loading repositories…" : "Select a repository"}</option>
              {repos.data?.items.map((repo) => (
                <option key={repo.fullName} value={repo.fullName}>
                  {repo.fullName}
                </option>
              ))}
            </select>
          </Field>
          {repos.isError && (
            <div className="grid justify-items-start gap-2">
              <p role="alert">{requestMessage(repos.error, "Could not load repositories.")}</p>
              <Button size="sm" onClick={() => void repos.refetch()} loading={repos.isFetching}>
                Try again
              </Button>
            </div>
          )}
          <Field id="task-branch" label="Base branch">
            <input
              id="task-branch"
              required
              maxLength={200}
              value={draft.baseBranch}
              disabled={fieldsLocked}
              onChange={(event) => onChange({ ...draft, baseBranch: event.target.value })}
            />
          </Field>
          <Field
            id="task-prompt"
            label="Task"
            hint={
              <output htmlFor="task-prompt" aria-live="off">
                {draft.prompt.length.toLocaleString("en-US")} / 20,000 characters
              </output>
            }
          >
            <textarea
              id="task-prompt"
              aria-describedby="task-prompt-hint"
              required
              rows={6}
              maxLength={20_000}
              value={draft.prompt}
              disabled={fieldsLocked}
              onChange={(event) => onChange({ ...draft, prompt: event.target.value })}
            />
          </Field>
          {validationError && <p role="alert">{validationError}</p>}
          {start.isError && (
            <p role="alert">{requestMessage(start.error, "Could not start the task. Try again.")}</p>
          )}
          {awaitingConfirmation && (
            <p className="text-sm text-muted">Submit the same task again to check whether it started.</p>
          )}
          <Button
            className="justify-self-start"
            type="submit"
            variant="primary"
            loading={start.isPending}
            disabled={!draft.repo || !draft.baseBranch || !draft.prompt.trim()}
          >
            {start.isPending ? "Starting task…" : "Start task"}
          </Button>
        </form>
      )}
    </Sheet>
  );
}

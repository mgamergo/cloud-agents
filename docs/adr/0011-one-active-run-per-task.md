# 0011. One active run per task

Status: accepted

## Context

A task could start on up to four models at once. Each model got its own run, branch and draft pull request, and
the task page compared them. That made one request cost up to four times as much, left the reviewer several
competing pull requests, and spread the idea of "attempt" across two dimensions, model and number. It also
needed a second event stream that multiplexed runs, and a second page to show them.

## Decision

A task has at most one run that isn't finished. Attempts are numbered 1, 2, 3 and so on, whichever model runs
them.

- `POST /v1/tasks` takes one optional `model`.
- `POST /v1/tasks/:id/retry` starts the next attempt, optionally on another `model`. It returns `409` while an
  attempt is still going.
- `retryTask` locks the task row, then its runs, then reads the runs again in a new statement. A failing run can
  queue its own automatic retry, and that second read is what sees one committed while the locks were being
  taken. The task lock is `FOR NO KEY UPDATE`, because the automatic retry already holds its run row and needs a
  foreign-key lock on the task. A full `FOR UPDATE` could deadlock with it.

## Alternatives considered

- **Keep parallel runs behind a setting.** The API, the stream and the pages would still have to support both.
- **A partial unique index on unfinished runs.** The strongest guarantee, but it can't be created while a
  deployment has unfinished runs from an old parallel task. It is worth adding once those have drained.

## Consequences

- Comparing models takes longer, because attempts run one after another.
- No migration is needed. Tasks that ran several models keep their runs and list them as attempts, some of which
  share a number. `runs_task_attempt_model_key` stays in place for those rows.
- `models`, `runIds`, `POST /v1/tasks/:id/runs`, `POST /v1/runs/:id/retry` and `GET /v1/tasks/:id/stream` are
  removed. Deploy the API and web app together.
- Parallel runs that are active during the upgrade carry on to the end, and may still be retried automatically.
  Let them finish or cancel them first. Until they finish, the task list shows only the newest of them.

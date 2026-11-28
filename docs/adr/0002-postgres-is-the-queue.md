# 0002. Postgres is the source of truth and the run queue

Status: accepted

## Context

Creating a task must result in exactly one run that some orchestrator eventually executes. The classic
design writes the task to a database and then publishes a job to a broker (SQS, Kafka, a Redis list). A
crash between the two writes leaves either a task with no job (it never runs) or a job with no task (a
ghost). That is the dual-write problem.

## Decision

The `runs` table is the queue. A queued job is a row with `status = 'QUEUED' AND available_at <= now()`.

- The API inserts the task and its first run in **one transaction**. Either both exist, or neither does.
- Orchestrators claim with `SELECT … FOR UPDATE SKIP LOCKED` inside an `UPDATE … RETURNING`, so concurrent
  replicas get different rows without waiting on each other, and a claimed row stops matching the queue
  predicate the moment the transaction commits.
- A partial index `ON runs (available_at) WHERE status = 'QUEUED'` keeps the claim query reading a tiny
  index however many finished runs accumulate.
- Delayed retries need no scheduler: a retry is a new row with `available_at` in the future.
- Wake-ups use `LISTEN/NOTIFY` (published by a trigger) for speed and a 2-second poll for correctness,
  because a notification sent while a listener is reconnecting is lost.

## Alternatives considered

- **A separate broker (SQS, Kafka, RabbitMQ).** Needed at thousands of claims per second or when many
  independent services consume the same stream. We need tens per second. It would also force a transactional
  outbox to make the dual write safe.
- **A Redis list or stream as the queue.** Fast, but it is a second system to keep consistent with
  Postgres, and its durability is weaker than the database that holds the task.

## Consequences

- One fewer system to run, and arbitrary SQL over the queue ("what is user X running?").
- Claims cost one index lookup and one row update. At high scale, claim throughput is bounded by Postgres
  write capacity. That is the point where a broker plus an outbox becomes worth it.

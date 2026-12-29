# Architecture

Cloud Agents takes a sentence like "add rate limiting to the login endpoint", runs an AI agent against a
fresh clone of the repository inside an isolated container, streams everything the agent does to the
browser in real time, and ends with a draft pull request.

## Components

| Component | Job | State it owns |
|---|---|---|
| **Control plane** (`apps/web`) | Create, watch, cancel and retry runs | None (cache only) |
| **API server** (`apps/api`) | Validates commands, writes intent to Postgres, streams history + live events over SSE | None |
| **Postgres** | Source of truth: tasks, runs (also the queue), the durable transcript | Everything that matters |
| **Orchestrator** × N (`apps/orchestrator`) | Claims runs, owns them by lease, boots and destroys sandboxes, enforces limits, finalizes to a PR, reaps | Leases, in Postgres |
| **Sandbox provider** (`packages/sandbox-provider`) | One interface over Docker (and later gVisor / Firecracker) | Labels on containers |
| **Sandbox** (one per run, `sandbox/`) | Runs the adapter and the agent loop over a clone of the repo | `/workspace`, until the diff is uploaded |
| **Credential proxy** (`apps/proxy`) | The sandbox's only way out: injects the model key, serves read-only git, meters tokens | Per-run usage counters, in Postgres |
| **Run gateway** (`apps/gateway`) | Accepts the sandbox's outbound WebSocket, writes events to Redis, takes artifact uploads | None |
| **Redis Streams** | Hot path: per-run live events, plus a sharded work queue for persistence | Recent events (hours) |
| **Persistor** × N (`apps/persistor`) | Drains the work streams into Postgres idempotently | None |
| **Object storage** (S3; SeaweedFS locally) | Diffs and full transcripts | Blobs |
| **GitHub** (via a GitHub App) | Receives a branch and a draft PR | Repos |

```
 Browser ──REST──▶ API ──1 txn: task + run──▶ Postgres ◀──claim · lease · CAS── Orchestrator ──create/destroy──▶ Sandbox provider
    ▲               │  ▲                          ▲                                   │                               │
    └──────SSE──────┘  │ LISTEN run_status        │ INSERT … ON CONFLICT              │ finalize: diff → branch → PR  ▼
                       │                          │                                   ▼                         Sandbox (per run)
                       └─XREAD run:{id}:events─ Redis ◀──XADD ×2 in MULTI── Gateway ◀──dial-out WebSocket──  adapter + agent loop
                                                  │                          │                                     │
                                              XREADGROUP                 diff upload ──▶ Object storage            │ all HTTP out
                                                  ▼                                                                ▼
                                              Persistor                                    Credential proxy ──▶ Model API, GitHub (read)
```

## Three ideas that hold the design together

1. **One source of truth.** Postgres is the truth. Redis is a fast, short-lived copy. NOTIFY messages are
   hints that say "go and look". When two places disagree, Postgres wins, and every component can re-read
   Postgres and recover.
2. **At-least-once delivery plus idempotency.** Every message may arrive twice, and every receiver makes the
   second delivery a no-op: unique keys, compare-and-set updates, deterministic names.
3. **The agent is hostile.** It reads untrusted text and runs shell commands. The sandbox holds no secrets,
   can reach only the proxy and the gateway, and can change nothing without a human reviewing a draft PR.

## The run state machine

```
QUEUED ──claim──▶ PROVISIONING ──hello──▶ RUNNING ──done + diff──▶ FINALIZING ──PR──▶ SUCCEEDED
  │                    │                     │                         │
  │cancel              ├──cancel──┐  ┌───────┤cancel                   └──▶ FAILED
  ▼                    │          ▼  ▼       │deadline
CANCELLED ◀─destroyed── CANCELLING ◀┘        └──▶ TIMED_OUT
                (any non-terminal state can also go to FAILED)
```

A task has one active run at a time. Retrying creates the next attempt, optionally on another model, and is
refused while an attempt is still going ([ADR 0011](adr/0011-one-active-run-per-task.md)).

Every transition is a compare-and-set that names the states it may leave, and owners also fence on
`worker_id`. The allowed edges are defined once in `packages/contracts/src/status.ts`.

## Task and run API

These routes need a session cookie and return only the caller's own tasks and runs.

| Route | What it does |
| --- | --- |
| `POST /v1/tasks` | Creates a task and its first run. Takes `repo`, `prompt`, and optionally `baseBranch` and `model`. Needs an `Idempotency-Key` header, and repeating a key returns the original task |
| `GET /v1/tasks`, `GET /v1/tasks/:id` | The task list with each task's latest run, or one task with every attempt |
| `POST /v1/tasks/:id/retry` | Starts the next attempt, on the previous model unless `model` is given. `409` while an attempt is active |
| `GET /v1/runs/:id` | Status, timings, tokens, cost and pull request |
| `POST /v1/runs/:id/cancel` | Cancels a run, and is safe to repeat. `409` once the run is publishing, or has ended some other way |
| `GET /v1/runs/:id/events` | A page of the stored transcript |
| `GET /v1/runs/:id/stream` | Server-sent events: the stored transcript, then live |
| `GET /v1/runs/:id/diff` | The patch, once the agent has finished |
| `GET /v1/stream/runs` | Server-sent events: status changes for all of the caller's runs |
| `GET /v1/repos`, `GET /v1/models` | What the caller can pick when starting a task |

## The run page

A task opens on its latest attempt, and earlier attempts stay available on the same page.

- **Timeline.** A run is drawn as four phases: queued, sandbox, agent and publish. Tool calls sit inside the agent
  phase, and selecting one opens it in the transcript. Phase edges come from Postgres and tool times from the
  sandbox's clock, so each tool call is kept inside its phase.
- **Test results.** A test command shows as passed only when the result proves it. The exit code belongs to the
  last command in a line, so `npm test | tail` succeeds even when the tests fail. A piped run therefore needs the
  complete summary that Node's test runner prints, with no failures. Any other result that can't be confirmed is
  shown as a plain command.
- **Changes.** The diff appears when the agent finishes, because the sandbox uploads it once at the end.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `apps/api` | Session-authenticated REST API and SSE streams |
| `apps/gateway` | Run WebSocket ingest and artifact uploads |
| `apps/github-mock` | Fixture Git server and draft PR API |
| `apps/orchestrator` | Run claims, sandbox lifecycle, recovery, and draft PR publication |
| `apps/persistor` | Redis stream consumption and durable transcript writes |
| `apps/proxy` | Model forwarding, metering, and read-only Git |
| `apps/web` | React control plane |
| `packages/contracts` | Shared schemas, types, and run states |
| `packages/db` | Postgres access, schema, and migrations |
| `packages/mock-model` | Scripted Anthropic-compatible model responses |
| `packages/sandbox-provider` | Sandbox lifecycle interface and Docker implementation |
| `packages/server-kit` | Shared server utilities for config, storage, tokens, and streams |
| `sandbox/adapter` | Agent loop and tools that run inside each sandbox |
| `sandbox/image` | Sandbox image definition |
| `tests/e2e` | Cross-service integration tests |
| `fixtures` | Sample repository used by the mock stack |
| `infra` | Compose stack, container build files, and local configuration |
| `scripts` | Stack smoke, demo, and chaos checks |
| `docs` | Architecture, roadmap, and decision records |

## Decisions

Significant decisions are recorded as ADRs in [`docs/adr`](adr). Start with
[0001](adr/0001-typescript-monorepo.md) and [0002](adr/0002-postgres-is-the-queue.md).

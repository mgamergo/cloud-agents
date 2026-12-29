# Cloud Agents

Describe a code change. An AI agent makes it in an isolated container, you watch it work, and it comes back as a
draft pull request.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/run-dark.png">
  <img alt="A finished run: a timeline of what the agent did, its transcript, and the resulting diff" src="docs/screenshots/run-light.png">
</picture>

Handing a repository to a language model that runs shell commands raises two hard problems: it can't be trusted,
and it takes long enough that something will crash halfway through. Cloud Agents is built around both.

- **The sandbox holds no secrets.** The model key and GitHub credentials stay in other services. The agent's
  container has no route to the internet, only to a proxy that adds the key and a gateway that takes its events.
- **Any one process can die mid-run.** Runs are leased, events are replayed, and publishing is repeatable. CI
  kills each service in turn and checks that every run finishes with a complete transcript and one pull request.

## How it works

```mermaid
flowchart LR
  browser[Browser] -- REST and SSE --> api[API]
  api -- task and run --> pg[(Postgres)]
  orch[Orchestrator] -- claim and lease --> pg
  orch -- create and destroy --> box[Sandbox]
  box -- events --> gw[Gateway]
  box -- model calls and clone --> proxy[Credential proxy]
  gw --> redis[(Redis Streams)]
  redis -- live --> api
  redis --> persistor[Persistor] --> pg
  proxy --> model[Model API]
  proxy -- read only --> github[GitHub]
  orch -- branch and draft PR --> github
```

1. The API writes the task and its run to Postgres in one transaction. The `runs` table is also the queue.
2. An orchestrator claims the run, takes a lease on it, and starts a container.
3. The agent clones the repository, then reads, edits and runs commands until it is done. Its events reach your
   browser through Redis and are stored in Postgres.
4. The orchestrator checks the patch for things an agent shouldn't change, such as CI workflows or anything that
   looks like a credential. It then pushes a branch and opens a draft pull request.

A task runs one agent at a time. If you don't like the result, retry it, on a different model if you want.

The [architecture guide](docs/architecture.md) covers the components, the run state machine and the API.

## Engineering decisions

| Problem | Approach | Details |
| --- | --- | --- |
| Creating a task must queue exactly one run | Postgres is the queue. Workers claim rows with `FOR UPDATE SKIP LOCKED` | [ADR 0002](docs/adr/0002-postgres-is-the-queue.md) |
| A worker can stall, lose its run, then wake up | Leases, with every write fenced on the current owner | [ADR 0007](docs/adr/0007-leases-and-fencing.md) |
| Live viewers and the stored transcript need different things from the same events | Two Redis streams, numbered events, and inserts that ignore duplicates | [ADR 0005](docs/adr/0005-event-pipeline-two-streams.md) |
| A crash while publishing must not open a second pull request | Every step can run again and ends in the same result | [ADR 0008](docs/adr/0008-convergent-run-finalization.md) |
| Containers outlive the process that started them | Recovery under the lease, and a sweep by container label | [ADR 0009](docs/adr/0009-recover-runs-and-reap-sandboxes.md) |
| A retry can race an automatic retry | One active run per task, decided under a row lock | [ADR 0011](docs/adr/0011-one-active-run-per-task.md) |

## Run it locally

You need Docker Engine 28 or later with Compose, Node.js 24 or later, and Bun 1.4.2. No accounts or API keys: a
scripted model and a local Git server stand in for the real services.

```sh
bun install
bun run stack:up
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000), sign in with any name, and start a task with the prompt
`Fix the failing test`. The agent finds the bug in the sample repository, fixes it, and reruns the tests.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/tasks-dark.png">
  <img alt="The task list, with the form for starting a new task" src="docs/screenshots/tasks-light.png">
</picture>

`bun run demo` does the same from a terminal, then cancels a second run and checks that exactly one draft exists.
`bun run stack:down` stops the stack and keeps its data.

To use Claude or an OpenRouter model, a real GitHub App, single sign-on or gVisor, see
[deployment and configuration](docs/deployment.md).

## Development

| Command | What it does |
| --- | --- |
| `bun run check` | Lint, typecheck and unit tests |
| `bun run test:integration` | Integration tests against real Postgres, Redis and Docker |
| `bun run smoke` | One run through the whole stack, including sandbox isolation checks |
| `node scripts/chaos-stack.ts` | Kills services and sandboxes during runs. Use a disposable stack |
| `bun run dev:web` | The web app with hot reload, using the API on port 3001 |
| `bun run stack:up:obs` | The stack with Grafana, Tempo, Prometheus and Loki |

It is written in TypeScript throughout: Fastify, Postgres, Redis Streams and Docker behind a React app, with Zod
schemas shared between them. The agent loop is [written by hand](docs/adr/0003-hand-rolled-agent-loop.md).

## Limitations

- Sandboxes use Docker's default runtime unless you turn on gVisor. A container is a weaker boundary than a
  virtual machine.
- Rate limits are counted per process, so they multiply with the number of API replicas.
- A finished run can be retried, but you can't send it a follow-up message.

The [roadmap](docs/roadmap.md) lists what was built in each phase and what could come next.

# Cloud Agents

Cloud Agents runs AI coding agents in isolated Docker sandboxes. Give it a repository, a base branch,
and a task, and the agent works from a fresh clone. The React control plane streams the agent's
messages, tool calls, and run status live. When the run produces a change that passes policy checks,
the orchestrator publishes it as a draft pull request.

## Screenshots

Start a task from the home page, and choose one model or several to run side by side:

![Home page with the task composer and recent tasks](docs/screenshots/home.png)

Each model works in its own sandbox. The task page shows every agent's progress live and compares the results:

![Task page comparing three models on the same task](docs/screenshots/task.png)

The models available on this deployment, with their prices:

![Models page listing the available models and prices](docs/screenshots/models.png)

## Architecture

```text
browser <--- REST + SSE ---> web (Caddy + React) <--> api <--> postgres
                                                      |
                                                      +----> s3 (diffs)

sandboxes -- WebSocket + uploads --> gateway --> redis --> persistor --> postgres
                                        |          |
                                        v          +----> api (live events)
                                        s3

orchestrator <--> postgres (queue + leases)       sandboxes --> proxy --> github-mock (clone)
     |                                                        |
     +--> sandboxes (Docker lifecycle)                        +--> mock model or Anthropic
     +--> s3 (artifacts)
     +--> github-mock (push + draft PR)
```

Postgres also holds the durable transcript. The local `s3` service uses SeaweedFS. In live GitHub
mode GitHub replaces the mock as the repository upstream and publication target.
See the [architecture](docs/architecture.md) and [roadmap](docs/roadmap.md).

## Prerequisites

- Docker Engine **28.0.0 or later**, with the Docker Compose plugin and a running daemon accessible
  through `/var/run/docker.sock`. The sandbox bridge uses Docker's isolated gateway mode.
- Node.js **24 or later**, as declared in `package.json`.
- Bun **1.4.2**, the version pinned in `package.json`.
- Bash and curl for the terminal demo and smoke test.

## Quickstart with no accounts

From the repository root, install dependencies and start the full stack. A fresh checkout uses the
mock model and GitHub fixture by default. If you already have local Compose overrides, use the mock
values in [infra/.env.example](infra/.env.example) for this walkthrough.

```sh
bun install
bun run stack:up
```

1. Open [http://127.0.0.1:8000](http://127.0.0.1:8000). Enter any display name and choose **Sign in**
   to use development login.
2. Choose **New task**, select **acme/sample-repo**, leave **Base branch** set to `main`, and enter
   `Fix the failing test` in **Task**. Choose **Start task**.
3. The run page opens automatically. Watch **Transcript** for messages and tool activity. When the run
   succeeds, check **Diff** for the fix and **Pull request** for the URL assigned by the mock.

To watch a run from the terminal and verify the draft directly on the GitHub mock, run:

```sh
bun run demo
```

The demo signs in as **Cloud Agents Demo**, streams its fixture run, cancels a second run, and checks
that the mock has exactly one matching draft before printing its URL. Subsequent invocations reuse
the same two runs and replay their saved progress. The mock URL identifies a record on the internal
`github-mock` service. Compose does not publish a browser port for that service.

Stop the local stack when finished. The named volumes retain the database, artifacts, and mock PRs.

```sh
bun run stack:down
```

## Run against real services

Configure Compose settings in `infra/.env`, using [infra/.env.example](infra/.env.example) as a template.
Model calls and GitHub publication can be switched independently. Use a disposable repository when
testing live publication, since a successful task pushes a branch and opens a draft PR.

### Anthropic

- Set `MODEL_MODE=live` and set `ANTHROPIC_API_KEY` to a live Anthropic key.
- Replace the development `RUN_TOKEN_SECRET` with a shared secret of at least 32 characters.
  Compose passes it to the proxy, gateway, and orchestrator.
- The proxy defaults to `ANTHROPIC_BASE_URL=https://api.anthropic.com`; in live mode the URL must use HTTPS.
- The adapter defaults to `AGENT_MODEL=claude-opus-5-5`. Set it to another current Claude model that
  supports adaptive thinking and effort controls to change the model without changing the endpoint; older
  Claude models can reject those request settings.

Run `bun run stack:up` to apply the Compose settings.

### OpenRouter

OpenRouter's Anthropic-compatible endpoint can run non-Claude models through the same proxy and adapter.
Use the API root, not the Messages path: the proxy appends `/v1/messages` itself.

```sh
MODEL_MODE=live
ANTHROPIC_BASE_URL=https://openrouter.ai/api
ANTHROPIC_API_KEY=<OpenRouter key>
AGENT_MODEL=qwen/qwen4-35b-a3b
RUN_TOKEN_SECRET=<a new secret of at least 32 characters>
```

The adapter omits Anthropic's Claude-only server-side fallback for a non-Claude model ID. Usage responses
that omit counts or report them as null are metered as zero. Token counts come from the model response,
and costs use that model's catalog price table in `packages/contracts/src/model.ts`.

Run `bun run stack:up` after changing these values. `AGENT_MODEL` is passed to each sandbox at creation
time, so already-running sandboxes keep the model they started with.


### Parallel model fan-out

The control plane can start one task on up to four models. `AGENT_MODELS` is a comma-separated allowlist
of catalog ids from `packages/contracts/src/model.ts`; when unset, the API offers only `AGENT_MODEL`.
Unknown ids in an explicit `AGENT_MODELS` fail API startup rather than being advertised with unknown pricing.
When `AGENT_MODELS` is unset, a configured single `AGENT_MODEL` outside the catalog remains accepted for
backwards-compatible deployments and inherits conservative reference pricing. `GET /v1/models` returns the
authenticated catalog for the picker, and `GET /v1/config` exposes whether development login is enabled before
a session exists. OpenRouter cache prices are provider-routing reference rates, so non-Claude costs including
cache usage are estimates.

Fan-out runs share one task and are independent queue rows, branches and draft PRs. A run stores its model
in `runs.model`; legacy rows can be null, which means the deployment default. `POST /v1/tasks` accepts
`models` and returns `runIds` as well as the legacy first `runId`. `POST /v1/tasks/:id/runs` adds a different
model to a task, while `POST /v1/runs/:id/retry` retries one run in its own model lineage. Task lanes use
`GET /v1/tasks/:id/stream`, one SSE connection multiplexing all of that task's run events and statuses.

### GitHub App

Install a GitHub App on the target repository. Grant **Contents** and **Pull requests** read and
write access. Leave **Workflows** access disabled. The orchestrator requests a token scoped to the
target repository for each finalization attempt.

- Set `GITHUB_MODE=live`, `GITHUB_APP_ID` to the numeric App ID, and `GITHUB_APP_PRIVATE_KEY` to
  its RSA private key in PEM format. The orchestrator accepts PEM newlines or literal `\n` escapes.
- Set `DEV_REPOS` to a comma-separated list of `owner/repo:installation-id:default-branch`
  entries. Use the App's **installation ID** here. The API uses this list to populate the
  repository picker and select the installation for each task.
- Set `GIT_UPSTREAM=https://github.com` so the proxy can serve clones. For a private repository,
  give the proxy a separate read-only credential via `GIT_UPSTREAM_TOKEN`. Setting this token
  requires an HTTPS upstream.
- Set `WEB_URL` to the control plane's URL for links in the draft PR. It defaults to the local
  quickstart URL.

Run `bun run stack:up` to apply the settings, then choose the installed repository in **New task**.

### Sign-in with OIDC (e.g. Clerk)

Dev login requires `ENABLE_DEV_LOGIN=true` and an explicit `NODE_ENV` of `development` or `test`.
For real users, configure an OIDC provider on the API:

- `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_JWKS_URL` (set all three to enable OIDC), plus `OIDC_ALGORITHM`
  (default `RS256`) and optionally `OIDC_AUTHORIZED_PARTY` (Clerk's `azp`).
- Your front end signs the user in with the provider and posts the token to `POST /v1/auth/oidc`. The API
  verifies it against the JWKS (issuer, audience, expiry, subject and the pinned algorithm) and sets the
  normal session cookie.

#### Clerk front end

The bundled React app can perform the Clerk sign-in and token exchange. In the Clerk Dashboard, create a
JWT template with a dedicated audience, for example a template named `cloud-agents` whose claims include:

```json
{
  "aud": "cloud-agents",
  "name": "{{user.first_name}}"
}
```

Use the template name and audience exactly in `infra/.env`. The issuer is the Clerk Frontend API origin;
Clerk publishes its JWKS at that origin plus `/.well-known/jwks.json`.

```sh
VITE_CLERK_PUBLISHABLE_KEY=pk_test_or_live_...
VITE_CLERK_JWT_TEMPLATE=cloud-agents
CLERK_FRONTEND_API_URL=https://your-instance.clerk.accounts.dev
OIDC_ISSUER=https://your-instance.clerk.accounts.dev
OIDC_AUDIENCE=cloud-agents
OIDC_JWKS_URL=https://your-instance.clerk.accounts.dev/.well-known/jwks.json
SESSION_SECRET=<a new secret of at least 32 characters>
# Optional, but recommended: the exact browser origin of this control plane.
OIDC_AUTHORIZED_PARTY=http://127.0.0.1:8000
```

Clerk sign-in is enabled only when both `VITE_CLERK_PUBLISHABLE_KEY` and `VITE_CLERK_JWT_TEMPLATE` are
present. They are build-time values: `bun run stack:up` reads them from `infra/.env` while building the
React app, so changing them requires rerunning `stack:up`. The publishable key is designed for browser
exposure; never put a Clerk secret key in a `VITE_` variable. `CLERK_FRONTEND_API_URL` is not baked into
the React bundle; Compose passes it to Caddy, which uses that exact origin in the Content-Security-Policy
for Clerk's frontend API. The policy also allows only the Cloudflare/Clerk protection, image, worker and
inline-style sources required by Clerk, plus the Google Fonts hosts already used by the app.

After component sign-in, the app fetches a token for `VITE_CLERK_JWT_TEMPLATE` and posts it to
`POST /v1/auth/oidc`. Signing out of the control plane also signs out of Clerk when Clerk is enabled.
The login page reads `GET /v1/config` and shows development sign-in only when the API enables it; set
`ENABLE_DEV_LOGIN=false` for an OIDC-only deployment. For HTTPS deployments also use `NODE_ENV=production` and
`COOKIE_SECURE=true`.

Repository access is deny-by-default for OIDC users: each owner needs an explicit grant for a repository
and installation. Grants live in the `repo_grants` table and are managed by an operator; the owner ID is
shown by `GET /v1/me`. The API checks grants when creating or retrying a task. The finalizer checks
again before the branch push and before draft PR creation. A finalizer that observes the revocation
fails the run with `repo_grant_revoked`. A GitHub request can still complete if the deletion commits
after its last grant check, even as the request is starting.

To fully revoke access, delete the grant, cancel active runs, and let any runs already finalizing
settle. Then close any PR and delete any branch the runs left behind. See
[ADR 0010](docs/adr/0010-authentication-and-deployment-hardening.md) for the exact SQL.

### Rate limits

| Setting | Default | Over the limit |
|---|---|---|
| `API_WRITES_PER_MINUTE` | 60 write requests per owner per minute | `429` with `Retry-After` |
| `API_SSE_PER_OWNER` | 8 concurrent live streams per owner | `429` with `Retry-After` |
| `PROXY_MODEL_STAGING_MB` | 256 MiB of model request bodies in flight | `503` with `Retry-After: 1` |
| `PROXY_GIT_STAGING_MB` | 64 MiB of git upload bodies in flight | `503` with `Retry-After: 1` |

Logout and run cancellation are exempt from the write limit. Limits are per process, so with several
replicas the effective limit multiplies. Clients should wait for `Retry-After` and retry.

### gVisor sandbox runtime

Sandboxes run under Docker's default `runc`. For a stronger kernel boundary, install gVisor and register
`runsc` with Docker ([Docker docs](https://docs.docker.com/engine/daemon/alternative-runtimes/)), then set
`SANDBOX_RUNTIME=runsc` for the orchestrator. At startup the orchestrator checks that the runtime is
registered and launches a network-disabled probe container, and it exits with a clear error if either
fails, so a misconfigured host never accepts runs. `SANDBOX_DEPLOYMENT_ID` (Compose uses the project name)
labels each sandbox, so the reaper never touches sandboxes that belong to another deployment on the same host.

Upgrade every API replica before enabling OIDC. An older API that shares `SESSION_SECRET` and the
database would accept the new sessions without checking repository grants.

Before upgrading to deployment-scoped labels or changing `SANDBOX_DEPLOYMENT_ID`, drain active runs
and remove the old deployment's managed sandboxes. The scoped reaper cannot see sandboxes created
before the deployment label was added or with a different deployment ID. List managed sandboxes
and their deployment IDs on the Docker host:

```sh
docker ps -a --filter 'label=ca.managed=true' --format '{{.ID}}\t{{.Names}}\t{{.Label "ca.deployment_id"}}'
```

A blank deployment ID identifies a legacy sandbox. Verify which containers belong to the retiring
deployment before removing them, especially on a shared daemon.

## Development

Run commands from the repository root after `bun install`.

| Command | What it runs | Requirements |
| --- | --- | --- |
| `bun run lint` | Biome lint and formatting checks | Installed dependencies |
| `bun run typecheck` | TypeScript checks for services and web | Installed dependencies |
| `bun run test` | Vitest unit suite | Installed dependencies |
| `bun run test:integration` | Vitest integration suite using Testcontainers | Running Docker daemon |
| `bun run smoke` | Fixture PR, transcript, diff, metering, and sandbox isolation checks | Running mock Compose stack |
| `node scripts/chaos-stack.ts` | Recovery checks that interrupt services and sandboxes | Disposable, running mock Compose stack |
| `bun run demo` | Narrated run, cancellation, and mock draft verification | Running mock Compose stack |

`bun run check` runs lint, typecheck, and unit tests together. For `bun run dev:web`, Vite proxies
API requests to port 3001 by default. Use the local Compose API or start the host services with
`bun run infra:up` and run the API with `NODE_ENV=development` and `ENABLE_DEV_LOGIN=true`. Both
settings are in the host environment template. [.env.example](.env.example)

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

## Security model

- Model keys, GitHub credentials, and datastore credentials stay outside the sandbox. The
  adapter uses a short-lived run token to reach the gateway and proxy.
  [ADR 0005](docs/adr/0005-event-pipeline-two-streams.md) ·
  [ADR 0008](docs/adr/0008-convergent-run-finalization.md)
- Sandboxes join an internal bridge with no host address. The gateway accepts events and
  artifacts, and the proxy is the only path to external model or Git services. Git reads are
  limited to the run's repository. [Compose network configuration](infra/docker-compose.yml)
- Before pushing, the finalizer checks the staged paths and patch for disallowed changes
  such as workflow edits and possible credentials. It also scans PR text for common credential
  patterns. [ADR 0008](docs/adr/0008-convergent-run-finalization.md)

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Compose cannot create the isolated bridge, or smoke reports `sandbox bridge has a host address` | Check the Docker **server** version and use Engine 28.0.0 or later. Run `bun run stack:down` and `bun run stack:up` to recreate the bridge after upgrading. |
| Compose reports a port is already allocated | Free the occupied loopback port. Compose binds `8000` (web), `3001` (API), `5432` (Postgres), `6379` (Redis), and `8333` (S3). |
| `stack:up` exits while waiting for services to become healthy | Run `docker compose -f infra/docker-compose.yml ps -a` and `docker compose -f infra/docker-compose.yml logs --tail 80 migrate api gateway proxy github-mock`. A failed migration blocks the API and gateway. Proxy startup logs show invalid live model configuration. |
| Smoke reports `run did not reach SUCCEEDED within 180 seconds` or a terminal failure | Read the run JSON and service logs printed by smoke. If the run stays queued, check the orchestrator and its Docker socket mount. If clone or model calls fail in the mock walkthrough, check `GIT_UPSTREAM` and `MODEL_MODE` against the fixture defaults. |
| A run has a PR URL but the browser cannot load it | The mock stays on the Compose network. Run `bun run demo` to verify a draft in the mock, or `bun run smoke` for the full fixture verification. |

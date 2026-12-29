# Deployment and configuration

The default stack needs no accounts: a scripted model and a local GitHub fixture stand in for the real
services. This page covers replacing them, signing people in, and running the stack for real.

Compose reads its settings from `infra/.env`. Copy [infra/.env.example](../infra/.env.example) to create it, and
run `bun run stack:up` after each change. Model calls and GitHub publication switch independently. Use a
disposable repository while testing live publication, because a successful task pushes a branch and opens a
draft pull request.

## Anthropic

- Set `MODEL_MODE=live` and set `ANTHROPIC_API_KEY` to a live Anthropic key.
- Replace the development `RUN_TOKEN_SECRET` with a shared secret of at least 32 characters.
  Compose passes it to the proxy, gateway, and orchestrator.
- The proxy defaults to `ANTHROPIC_BASE_URL=https://api.anthropic.com`; in live mode the URL must use HTTPS.
- The adapter defaults to `AGENT_MODEL=claude-opus-5-5`. Set it to another current Claude model that
  supports adaptive thinking and effort controls to change the model without changing the endpoint; older
  Claude models can reject those request settings.

Run `bun run stack:up` to apply the Compose settings.

## OpenRouter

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

## Choosing models

`AGENT_MODELS` is a comma-separated list of catalog ids from `packages/contracts/src/model.ts`. People choose
one of them when they start a task, and can choose another when they retry it. When it is unset, only
`AGENT_MODEL` is offered.

The list limits what people can pick. A run without a pick uses `AGENT_MODEL`, listed or not, and a retry without
one keeps its previous model even if that has left the list.

- An id in `AGENT_MODELS` that isn't in the catalog stops the API from starting, so a model is never offered
  with unknown pricing.
- An `AGENT_MODEL` outside the catalog still works when `AGENT_MODELS` is unset. Its cost is estimated from
  conservative reference prices.
- OpenRouter's cache prices depend on the provider it routes to, so costs that include cache usage are estimates.

## GitHub App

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

## Sign-in with OIDC (e.g. Clerk)

Dev login requires `ENABLE_DEV_LOGIN=true` and an explicit `NODE_ENV` of `development` or `test`.
For real users, configure an OIDC provider on the API:

- `OIDC_ISSUER`, `OIDC_AUDIENCE` and `OIDC_JWKS_URL` (set all three to enable OIDC), plus `OIDC_ALGORITHM`
  (default `RS256`) and optionally `OIDC_AUTHORIZED_PARTY` (Clerk's `azp`).
- Your front end signs the user in with the provider and posts the token to `POST /v1/auth/oidc`. The API
  verifies it against the JWKS (issuer, audience, expiry, subject and the pinned algorithm) and sets the
  normal session cookie.

### Clerk front end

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
[ADR 0010](adr/0010-authentication-and-deployment-hardening.md) for the exact SQL.

## Rate limits

| Setting | Default | Over the limit |
|---|---|---|
| `API_WRITES_PER_MINUTE` | 60 write requests per owner per minute | `429` with `Retry-After` |
| `API_SSE_PER_OWNER` | 8 concurrent live streams per owner | `429` with `Retry-After` |
| `PROXY_MODEL_STAGING_MB` | 256 MiB of model request bodies in flight | `503` with `Retry-After: 1` |
| `PROXY_GIT_STAGING_MB` | 64 MiB of git upload bodies in flight | `503` with `Retry-After: 1` |

Logout and run cancellation are exempt from the write limit. Limits are per process, so with several
replicas the effective limit multiplies. Clients should wait for `Retry-After` and retry.

## gVisor sandbox runtime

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

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Compose cannot create the isolated bridge, or smoke reports `sandbox bridge has a host address` | Check the Docker **server** version and use Engine 28.0.0 or later. Run `bun run stack:down` and `bun run stack:up` to recreate the bridge after upgrading. |
| Compose reports a port is already allocated | Free the occupied loopback port. Compose binds `8000` (web), `3001` (API), `5432` (Postgres), `6379` (Redis), and `8333` (S3). |
| `stack:up` exits while waiting for services to become healthy | Run `docker compose -f infra/docker-compose.yml ps -a` and `docker compose -f infra/docker-compose.yml logs --tail 80 migrate api gateway proxy github-mock`. A failed migration blocks the API and gateway. Proxy startup logs show invalid live model configuration. |
| Smoke reports `run did not reach SUCCEEDED within 180 seconds` or a terminal failure | Read the run JSON and service logs printed by smoke. If the run stays queued, check the orchestrator and its Docker socket mount. If clone or model calls fail in the mock walkthrough, check `GIT_UPSTREAM` and `MODEL_MODE` against the fixture defaults. |
| A run has a PR URL but the browser cannot load it | The mock stays on the Compose network. Run `bun run demo` to verify a draft in the mock, or `bun run smoke` for the full fixture verification. |

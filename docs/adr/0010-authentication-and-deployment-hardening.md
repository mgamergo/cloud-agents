# 0010. Exchange OIDC tokens for sessions and scope publication and sandbox resources

Status: accepted

## Authentication

The sign-in client obtains a signed ID token or a JWT access token from its provider and sends
`POST /v1/auth/oidc` with `Authorization: Bearer <token>` from the application's origin. The endpoint
requires an explicit header and checks browser Fetch Metadata when present. The API uses one configured
issuer and JWKS URL, a dedicated audience, and a pinned asymmetric algorithm. It checks the signature,
issuer, expiry, audience and subject, and can pin `azp` when the provider supplies that claim. JOSE caches
remote keys and reloads the set for rotation. Only HTTPS provider URLs are accepted outside local
loopback development. The exchange returns `Me` and sets the existing seven-day HttpOnly, SameSite=Lax
session cookie, which also authenticates EventSource connections. Production OIDC requires a Secure cookie.

The exchange lets a deployment supply its provider's login UI without adding an SDK or client secret to
Cloud Agents. A same-origin SPA integration can exchange the token, clear the previous
owner's query cache, and open the dashboard. The bundled login page is the local dev flow. For Clerk,
configure the Frontend API issuer and its `/.well-known/jwks.json` URL, select RS256, and use a JWT
template with the configured `aud` claim. Set `OIDC_AUTHORIZED_PARTY` to the trusted sign-in
application's origin to verify Clerk's `azp` claim. [Clerk JWT templates](https://clerk.com/docs/guides/sessions/jwt-templates), [Clerk verification guide](https://clerk.com/docs/guides/sessions/manual-jwt-verification).

The exchange verifies each provider token when presented. An issued Cloud Agents session expires on
its own schedule.

## Repository authorization

`DEV_REPOS` is the repository catalog and binds each repo to an installation and default branch.
An OIDC owner needs an exact `repo_grants` row for the owner ID, catalog repo name, and installation ID.
Owner IDs use an `oidc:` prefix followed by the unpadded base64url SHA-256 hash of a JSON array with the
exact issuer and subject. Use the ID from `GET /v1/me` to manage grants. A separate `dev:` namespace
keeps development identities distinct. The name-only flow requires `ENABLE_DEV_LOGIN=true` and
an explicit `NODE_ENV` of `development` or `test`.

Operators manage grants with Postgres administration. For example, bind the three values in:

```sql
INSERT INTO repo_grants (owner_id, repo_full_name, installation_id) VALUES ($1, $2, $3);
DELETE FROM repo_grants WHERE owner_id = $1 AND repo_full_name = $2 AND installation_id = $3;
```

Postgres makes these changes visible to all replicas without restarts. The API filters `/v1/repos`
and checks the grant in the task creation or retry transaction. The finalizer checks the live grant when
starting finalization, before minting a GitHub token, before pushing the branch, and before creating
a draft PR. A revocation observed by the finalizer fails the run with `repo_grant_revoked`. A deletion
can commit after the last check for a GitHub request, in which case the request can still start or
complete. To fully revoke access, delete the grant, cancel active runs, wait for any runs already
finalizing to settle, and close any PR and delete any branch they left behind.

For `dev:` owners, deleting the grant does not revoke access while dev login is enabled in the API or
the orchestrator. Disable dev login in both processes to revoke that access. Dev login only starts with
`NODE_ENV` set to `development` or `test`, so this applies to local and test stacks only.

Previously queued tasks outside the dev namespace need explicit grants. On a local stack with dev
login enabled for both API and orchestrator, the catalog gives dev users their existing repo access.

## Process budgets

- The API admits 60 authenticated writes per owner in each 60-second window by default. Valid sign-ins
  use the same budget as task creation and retry. Logout and run cancellation are exempt.
- Dashboard and run SSE routes share an eight-connection limit per owner. Closing a connection
  releases its slot. API throttling returns 429 with `Retry-After`.
- The proxy reserves 64 MiB for each model body (32 MiB body plus a copy) and 16 MiB of temp file space
  for each Git upload, including chunked bodies and small requests. The aggregate defaults are 256 MiB
  and 64 MiB respectively, allowing four concurrent requests of each kind. Reservations cover the
  request through forwarding and cleanup. The proxy returns 503 with `Retry-After: 1` when it cannot
  reserve capacity. Requests over the existing per-body limits still receive 413 when detected.
- Limits are in-process. The write and SSE allowance can multiply across API replicas, and each proxy has
  its own memory and disk reservation budget. Size shared disks for all proxies using them. The model
  provider's organization-level token quota is a separate resource.

## Docker runtime and deployment

`SANDBOX_RUNTIME` defaults to `runc`. To use gVisor, install it and register `runsc` on the Docker daemon,
then set `SANDBOX_RUNTIME=runsc`. The orchestrator checks the daemon's registered runtimes at startup.
It starts and removes a network-disabled probe using the configured sandbox image, so an unusable
runtime also fails startup. Build or pull that image before starting the orchestrator.
[Docker runtime registration](https://docs.docker.com/engine/daemon/alternative-runtimes/).

`SANDBOX_DEPLOYMENT_ID` is the stable value of the `ca.deployment_id` Docker label. Compose uses its
project name by default. Standalone processes default to `cloud-agents`. Use one ID across replicas
sharing a sandbox fleet and a distinct ID for each independent deployment on the same daemon. The
provider checks the deployment label on name collisions, lists and ID-based lifecycle calls. The reaper
uses this scoped provider. It cannot see managed sandboxes without a deployment label or with a
different deployment ID. Before upgrading to deployment-scoped labels or changing the ID, drain
active runs and remove the old deployment's managed sandboxes. List them on the Docker host:

```sh
docker ps -a --filter 'label=ca.managed=true' --format '{{.ID}}\t{{.Names}}\t{{.Label "ca.deployment_id"}}'
```

The last column is blank for legacy sandboxes. On a shared daemon, verify which containers belong
to the retiring deployment before removing them.

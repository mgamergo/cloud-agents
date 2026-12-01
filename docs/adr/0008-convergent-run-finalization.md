# 0008. Convergent Git publication under the run lease

Status: accepted

## Context

Field Manual §§6.6, 7.7 and 8.1–8.5 define finalization as artifact and transcript recovery, policy checks,
Git publication and a draft pull request. The process may stop between any two steps. The sandbox controls
the artifacts, and GitHub and Postgres commit independently.

## Decision

- The gateway creates each artifact once using S3 conditional PUT. Identical uploads can be retried
  while the run is active. The first upload binds the artifact bytes to the run. The finalizer validates
  the JSONL envelope, rejects live-only or foreign-run events, and inserts missing events by
  `(run_id, seq)` inside a statement guarded by the current lease. A missing or malformed artifact fails
  finalization. An empty diff succeeds without publishing.
- Build the commit in a fresh Git index with no working tree checkout, hooks, or inherited Git
  configuration. Fetch the configured base branch and verify that the recorded commit is in its history
  before applying the patch to that commit. This can transfer more history than the manual's shallow
  fetch. A base removed by a history rewrite produces a permanent error.
- Use `agent/<run-uuid>` and deterministic commit dates, identity and message. The branch never collides
  on short ID prefixes. The first push creates the ref with an empty expected value. Retries accept an
  identical remote commit and fail on an independently changed ref. This preserves the exact commit
  across a retry and protects edits made on the PR branch. The PR lookup includes closed and merged
  PRs so a human closing one cannot cause a retry to open another. A duplicate-create response causes
  another lookup.
- Apply policy to Git's staged paths and reconstructed patch. The manual leaves binary threshold and
  branch-protection filenames open. Allow up to five binary changes and cap declared binary hunks at
  5 MiB. Cap the uploaded patch at 5 MiB and the expanded scan at 10 MiB. Reserve case-insensitive
  `branch-protection` / `branch_protection` / `branchProtection` filename families,
  `.github/settings.yml` (including the YAML extension variant), and `.github/rulesets/`. Also treat
  changed submodule pointers as a submodule policy violation. Each violation has its own error code.
  The dependency budget allows a built-in pattern scan for common credential formats in paths and
  added content. Its coverage is narrower than a dedicated scanner's and does not decode arbitrary
  encoded or archived content.
- Use Node's RS256 signing and HTTP client for the App JWT and the three REST requests. Each attempt
  mints a repository-scoped installation token with Contents and Pull requests write permissions.
  The App should have these permissions and no Workflows permission. Tokens live in memory, with
  Git HTTPS headers supplied through the child process environment. Minting instead of caching
  simplifies token lifecycle at the cost of one request per attempt. The local mock uses the same
  token request and repository permissions with a fixture-only credential and a single installation.
  Its PR records survive a process restart on the mock's Git volume.
- Read access stays on the existing proxy path. To use live GitHub, configure `GITHUB_MODE=live`,
  `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `WEB_URL` on the orchestrator, and point `GIT_UPSTREAM`
  on the proxy at `https://github.com`. Private repositories require a separate read-only upstream
  credential via `GIT_UPSTREAM_TOKEN`. The task must name the real installation ID, which the dev stack
  can supply through `DEV_REPOS`.
- Poll for expired FINALIZING leases using the same worker identity and Postgres row locks as queue
  claims. This slice adopts only FINALIZING runs. Policy and permanent errors use the existing
  failure CAS with lease expiry checked in the write. Transient errors leave the run FINALIZING
  and the owner retries with bounded exponential backoff on heartbeats. The phase 7 reaper can
  address the rest of the states.

## Consequences

The finalizer checks its lease and local heartbeat fence immediately before issuing a push or PR
creation. GitHub can still accept a call that was already in flight when the lease expired. Deterministic
refs and PR lookup make recovery safe, and the expired worker's result CAS updates zero rows.

Policy failures and permanent errors detected before publication leave no branch. GitHub requires a
pushed head before it accepts a PR. If GitHub permanently rejects the subsequent PR creation, the run
fails and its policy-checked branch can remain. Removing the branch as compensation could undo a
concurrent recovery or affect work that has already been reviewed.

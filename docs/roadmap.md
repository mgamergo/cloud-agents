# Roadmap

Each phase is a vertical slice: it ends with something that runs and a test that proves it. Each phase is
one branch and one pull request.

Legend: ✅ implemented · 🚧 in progress · ⏳ planned · ⏸ deferred · 💡 future idea (not scheduled)

| Phase | Scope | Done when | Status |
|---|---|---|---|
| 0. Foundation | Monorepo, tooling, CI, Compose data stores, schema + migrations, contracts, CAS helper | `bun run check` passes; migration + CAS integration tests pass in CI | ✅ |
| 1. Sandbox + agent loop | Adapter, agent loop with bash + editor tools, path confinement, truncation, sandbox image, mock model | The adapter fixes a seeded bug in a fixture repo against the mock model and prints a diff | ✅ |
| 2. Event pipeline | Gateway (WebSocket ingest, acks, artifact upload), Redis two-stream write, persistor | Events reach `run_events`; killing the persistor mid-run loses and duplicates nothing | ✅ |
| 3. Orchestrator | Claim loop, leases + heartbeat + fencing, Docker provider, provisioning, watchdog | A queued run is claimed and provisioned; 5 claimers × 100 runs never double-claim | ✅ |
| 4. API + live UI | REST, idempotent create, SSE stitching, dashboard stream, React control plane | Create from the browser and watch live; reconnects show no gap or duplicate | ✅ |
| 5. Credential proxy | `/llm` with key injection + metering + budget, `/git` read-only for one repo (served by the GitHub mock's read side), internal network, a real sandbox container end to end | Inside a sandbox, `env` shows no real secret and the internet is unreachable | ✅ |
| 6. Git + PRs | GitHub App tokens, finalizer, policy checks, idempotent PR, local GitHub mock | A draft PR appears; re-running finalize creates no second PR | ✅ |
| 7. Reliability | Cancel, reaper, adoption, retries with backoff, graceful shutdown, chaos tests | Killing any one process mid-run loses no run and leaks no sandbox | ✅ |
| 8. Observability | OpenTelemetry trace per run, Prometheus metrics, cost accounting in the UI | One trace shows a whole run; cost appears live | ✅ |
| 9. Hardening + docs | gVisor runtime option, rate limits, README quickstart, demo script | A stranger can follow the README and run it | ✅ |
| 10. One run per task | One active run per task with retry on another model, a single run page with a timeline, light and dark themes, new README and deployment guide | Retrying during an active attempt returns `409`; the browser walkthrough passes on desktop, tablet and phone | ✅ |

## Deferred

None. Phase 8 was initially deferred until after phase 9 and is now implemented.

## Future ideas (not scheduled)

- 💡 Follow-up messages on a finished run ("now add tests"), as another run on the same task.
- 💡 Workspace checkpoints every N turns, so a lost sandbox resumes instead of restarting.
- 💡 Warm sandbox pools sized with Little's law; Firecracker snapshot restore.
- 💡 GitHub webhooks to record merged/closed outcomes (merge rate is the metric that matters).
- 💡 Partition `run_events` by UUIDv7 range for cheap retention.
- 💡 An eval harness that replays a benchmark of tasks whenever the agent prompt changes.

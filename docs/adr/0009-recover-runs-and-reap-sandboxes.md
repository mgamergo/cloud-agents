# 0009. Recover runs under the lease and reap sandboxes by label

Status: accepted

The database owns cancellation intent and lease expiry. A cancel of a queued run ends it in one CAS.
Provisioning and running attempts enter CANCELLING. Repeated calls return the current cancellation
status. FINALIZING refuses cancellation because publication may already have started. Other finished
attempts return conflict. The owner waits for local provisioning to settle, then confirms Docker
removal before writing CANCELLED. If the old owner died without recording the sandbox ID, its successor
looks up managed containers by run label. A Docker call submitted before lease loss can still complete
after handoff. The label sweep catches any such late container.

| Expired state | Recovery |
|---|---|
| QUEUED | Normal queue claim when available. It has no lease to adopt. |
| PROVISIONING | Take the lease and fail with `lost_worker` if the sandbox is alive or `sandbox_lost` otherwise. Both allow a new attempt. A successful hello racing recovery can still move it to RUNNING and win the status CAS. |
| RUNNING | Keep the sandbox if the provider confirms it is running. A sandbox that sent hello before its ID was recorded can be found by label. If exited or missing, fail with `sandbox_lost` and allow a new attempt. A healthy owner also checks this on heartbeat. |
| FINALIZING | Take the lease and retry on the same branch and PR. Its sandbox can be destroyed because completion checks durable artifacts. |
| CANCELLING | Take the lease and complete sandbox cleanup and cancellation. |
| Terminal | Skip adoption. The labeled sweep handles any leftover sandbox. |

Lease takeovers use the queue's row lock pattern on the two-second claim poll. A missed heartbeat
cannot revive an expired lease. An active worker checks the lease before side effects and includes the
worker ID and unexpired lease in its state writes. Takeover itself does not start a new sandbox. It can
therefore proceed even when the worker has reached its sandbox claim limit.

The sweep uses a Postgres advisory lock so one replica lists and removes at a time. Every 30 seconds it
compares managed sandbox labels with a fresh database snapshot. It removes containers over two minutes
old if the run is missing, queued, finalizing, terminal, or records a different sandbox ID. A matching
active sandbox, or one with no saved ID during provisioning, execution, or cancellation, stays available
to the adopter. A cleanup error is retried on the next sweep.

Automatic retries are capped at three total attempts. The schedule is 30 or 60 seconds plus up to
10 seconds of jitter, with a 120-second delay ceiling. At the cap, `retry_exhausted` includes the
underlying failure in the error message. Git transport outages during clone and socket interruptions
during model streaming can also trigger a new attempt. Stalls retain their existing non-retryable
classification. Transient publication errors retry in place with backoff up
to 60 seconds between tries. The five-minute overall deadline starts when the run enters FINALIZING
and survives adopter changes. Expired runs fail with `finalize_deadline_exceeded`. The owner checks
the database deadline before external publication steps and the watchdog expires stalled finalizations
independently. Finalizers have their own concurrency limit, two per worker by default. They free
sandbox capacity for other runs, including runs with the same owner.

A draft PR and its ref can outlive the finalizer that published them. We retain result branches when an
attempt fails. GitHub stores ref and PR state separately, so a check for a PR followed by ref deletion
could race a PR creation already in flight from a previous owner. The sweeper only manages sandbox
resources. This preserves the trade-off in ADR 0008 and allows manual review of any leftover
policy-checked branch.

The gateway verifies both immutable result objects before committing a done transition. A missing
object or transient storage error closes the socket for reconnect and replay. A completed done can
be acknowledged after replay without another artifact read because the earlier CAS already accepted it.

On SIGTERM the orchestrator stops claims and gives in-flight work up to ten seconds to finish before
closing its local fence and expiring its active leases. The service watchdog forces shutdown after
25 seconds if a dependency blocks cleanup. Compose gives the services 30 seconds. Gateway and GitHub
mock HTTP requests have an eight-second drain budget. Gateway sockets can reconnect and replay,
persistor consumers can reclaim unacknowledged messages, and the proxy drains usage writes after
closing upstream requests.

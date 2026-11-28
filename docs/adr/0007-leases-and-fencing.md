# 0007. Orchestrator replicas own runs through expiring leases, fenced by worker_id

Status: accepted

## Context

Several identical orchestrator replicas claim and drive runs. Any of them can crash, be paused (GC, a
stalled VM, a laptop lid), or lose its database connection at any moment. Something must answer two questions
at all times: *who is responsible for this run?* and *what stops a replica that has lost that responsibility
from acting as if it still had it?*

## Decision

1. **Claim with `FOR UPDATE SKIP LOCKED`.** Concurrent replicas get different rows without waiting. The claim
   moves the run to PROVISIONING and writes `worker_id` and `lease_expires_at = now() + 30 s` in the same
   statement.
2. **Per-owner concurrency through a transaction-scoped advisory lock** on the owner id, so two replicas
   cannot both count "2 active" and both claim a third.
3. **Leases, renewed by a heartbeat** every 10 s for all owned runs in one UPDATE. A run missing from the
   heartbeat result is no longer ours: the owner re-reads it to tell "someone else took it" (do nothing) from
   "it finished" (destroy its sandbox).
4. **Fencing.** Every write an owner makes includes `AND worker_id = $me`. A replica that froze for longer than
   its lease and woke up after another replica adopted the run updates zero rows and learns it lost the run.
   The database checks the token; the stale process cannot be trusted to know it was asleep.
5. **One clock.** Lease expiry is computed with Postgres `now()` on both sides (renew and reap). Replica
   clocks drift; with one clock "expired" means the same thing to everyone.
6. **Self-fencing for side effects outside Postgres.** The database fence protects rows but cannot fence
   calls to Docker or GitHub. A replica whose heartbeats have failed for longer than about two-thirds of the
   lease stops all side effects (no destroys, no pushes) until a heartbeat succeeds again.
7. **Worker id = hostname + random suffix, generated at boot.** A restarted process never mistakes an old
   lease for its own.

## Alternatives considered

- **A leader that assigns runs** (ZooKeeper/etcd election). One more system, and the leader is a bottleneck
  and a failover event. Leases on rows give the same guarantee per run, with no global leader.
- **No expiry ("owned until released").** A crashed owner would own its runs forever.
- **Trusting the replica's own timer to stop acting.** Exactly the process that was paused cannot know it
  was paused; only a token checked by the database is safe.

## Consequences

- Lease length trades recovery time against heartbeat load: 30 s leases with 10 s heartbeats tolerate two
  missed heartbeats and recover a dead replica's runs within ~30 s.
- Every owner-side status change must go through `transition(..., workerId)`; an unfenced write is a bug.
- Liveness (someone takes over) comes from the lease; safety (the old owner cannot overwrite the new one)
  comes from the fence. Both are needed.

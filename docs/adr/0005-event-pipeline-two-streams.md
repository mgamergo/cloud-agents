# 0005. Event pipeline: WebSocket ingest, two Redis streams, an idempotent persistor

Status: accepted

## Context

Every run produces events (text deltas, tool calls, tool results, usage). They have two consumers with
opposite needs:

- **Live viewers** want one run's events *now*, including token-by-token text.
- **The durable transcript** wants every run's persistable events *eventually*, with nothing lost and
  nothing duplicated, in Postgres.

The sandbox is untrusted and holds no database or Redis credentials.

## Decision

1. **The sandbox dials out** over a WebSocket to a stateless gateway, authenticating with its per-run token.
   No inbound ports on sandboxes.
2. **The adapter numbers events** (`seq`, per run, single writer) and keeps every persistable event until
   the gateway acks it. It resends unacked events after every reconnect.
3. **For persistable events, the gateway writes the persist stream first, then the live stream, then acks.**
   - `persist:{hash(run) % 8}` shards persistable events from all runs. A consumer group drains each shard.
   - `run:{id}:live` holds every event of one run for live viewers (`XREAD`), capped by `MAXLEN ~ 5000`.
     Its entry IDs are `<seq>-0`, unique and ascending by construction. See
     [`packages/server-kit/src/streams.ts`](../../packages/server-kit/src/streams.ts).

   The gateway uses the live stream to report which events it has stored when the adapter reconnects.
   Writing the persist stream first keeps a failed persist write out of that report. If the live write
   fails, the adapter resends the unacked event and Postgres ignores the duplicate.
4. **Persistors** (a consumer group, `XREADGROUP`) batch-insert into `run_events` with
   `ON CONFLICT (run_id, seq) DO NOTHING`, then `XACK` + `XDEL`. A crashed persistor's pending entries are
   taken over with `XAUTOCLAIM`. Entries delivered more than 5 times, or malformed, go to `persist:dlq`.
5. **Progress** (`last_event_seq`, `last_event_at`) is written by the gateway in batches every 2 s, never
   once per event.
6. **Status is not an event.** The gateway changes `runs.status` with compare-and-set:
   `hello` moves PROVISIONING → RUNNING, `done` RUNNING → FINALIZING, `fail` → FAILED / TIMED_OUT.

## Why two streams

A consumer group lives on one stream. With only per-run streams, persistors would need a group per run,
created and discovered dynamically, rebalanced over thousands of streams. With only one global stream, each
live viewer would read and filter everyone's events. Two streams split the two access patterns: per run for
reading one run, sharded for processing all runs.

## Alternatives considered

- **Postgres only** (insert every event, NOTIFY viewers). Thousands of rows per run just for a typing
  effect, NOTIFY's 8 KB payload limit, and the hot write path on the source of truth.
- **Kafka.** Partitions are the shards and consumer groups are native. Heavier to run, and per-run live
  reads need filtering or a topic per run. Worth it once many independent consumers read the same events.
- **Sandbox writes to Redis directly.** It would need Redis credentials inside an untrusted container.

## Consequences

- Delivery is at-least-once at every hop. Every receiver is idempotent on `(run_id, seq)`.
- Ephemeral `message.delta` events are best-effort: the adapter never resends them, and a delta whose
  first write arrives after a higher seq on a new socket is rejected as a duplicate. The UI can lose a
  fragment of the typing animation, and the persisted `message` event carries the authoritative text.
- With `appendfsync everysec`, a Redis crash can lose up to ~1 s of acknowledged events not yet persisted.
  The finalizer repairs this from the uploaded `transcript.jsonl` (end-of-run reconciliation, phase 6).
- The persist streams are never trimmed by length, because that would silently drop unprocessed work.
  Memory is freed by `XDEL` after ack.
- Ordered writes replace `MULTI` and keep the two keys independent, so Redis Cluster needs no hash tags.

import { RunEvent } from "@ca/contracts";
import type { Queryable } from "@ca/db";
import { FinalizeError } from "./finalize-errors.ts";

export function parseTranscript(runId: string, transcript: string): RunEvent[] {
  const lines = transcript.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => {
    try {
      const event = RunEvent.parse(JSON.parse(line));
      if (!event.ephemeral && event.runId === runId) return event;
    } catch {
      // Never include sandbox-supplied lines or validator diagnostics in errors.
    }
    throw new FinalizeError("finalize_failed", "Invalid transcript event");
  });
}

export async function reconcileTranscript(
  q: Queryable,
  runId: string,
  workerId: string,
  events: RunEvent[],
): Promise<void> {
  try {
    await q.query(
      `WITH owned AS (
         SELECT id FROM runs WHERE id = $1 AND worker_id = $2
           AND status = 'FINALIZING' AND lease_expires_at > clock_timestamp()
         FOR NO KEY UPDATE
       )
       INSERT INTO run_events (run_id, seq, type, payload, created_at)
       SELECT owned.id, e.seq, e.type, e.payload, e.ts
         FROM owned CROSS JOIN unnest($3::bigint[], $4::text[], $5::jsonb[], $6::timestamptz[])
           AS e(seq, type, payload, ts)
       ON CONFLICT (run_id, seq) DO NOTHING`,
      [
        runId,
        workerId,
        events.map((event) => event.seq),
        events.map((event) => event.type),
        events.map((event) => JSON.stringify(event.payload)),
        events.map((event) => event.ts),
      ],
    );
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("22")) {
      throw new FinalizeError("finalize_failed", "Transcript contains an event Postgres cannot store");
    }
    throw err;
  }
}

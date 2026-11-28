import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { RunEvent } from "@ca/contracts";
import { getRun, transition } from "@ca/db";
import { keys, parseEntry } from "@ca/server-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPipeline, waitFor } from "./harness.ts";

// The sandbox's bash tool needs a POSIX shell; run on Linux (CI, or scripts/test-in-linux.sh).
describe.skipIf(process.platform === "win32")("pipeline", () => {
  let pipeline: Awaited<ReturnType<typeof startPipeline>>;

  beforeAll(async () => {
    pipeline = await startPipeline();
  });

  afterAll(async () => {
    await pipeline?.stop();
  });

  async function transcriptFor(runId: string): Promise<RunEvent[]> {
    const run = await getRun(pipeline.pool, runId);
    assert(run?.transcriptObjectKey, "expected a transcript object key");
    const body = pipeline.blobs.objects.get(run.transcriptObjectKey);
    assert(body, "expected a transcript artifact");
    return body
      .trimEnd()
      .split("\n")
      .map((line) => RunEvent.parse(JSON.parse(line)));
  }

  async function countEvents(runId: string) {
    const { rows } = await pipeline.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM run_events WHERE run_id = $1",
      [runId],
    );
    return rows[0]?.n;
  }

  async function expectPersisted(runId: string, transcript: RunEvent[]): Promise<void> {
    await waitFor(async () => (await countEvents(runId)) === transcript.length);
    const { rows } = await pipeline.pool.query<{ seq: number }>(
      "SELECT seq FROM run_events WHERE run_id = $1",
      [runId],
    );
    expect(rows).toHaveLength(transcript.length);
    expect(new Set(rows.map(({ seq }) => seq))).toEqual(new Set(transcript.map(({ seq }) => seq)));
    const lastSeq = Math.max(...transcript.map(({ seq }) => seq));
    await waitFor(async () => (await getRun(pipeline.pool, runId))?.lastEventSeq === lastSeq);
  }

  async function hasLiveEvent(runId: string, type: RunEvent["type"]): Promise<boolean> {
    const entries = await pipeline.redis.xrange(keys.runEvents(runId), "-", "+");
    return entries.some(([, fields]) => parseEntry(fields)?.type === type);
  }

  async function expectCompletedRun(runId: string): Promise<void> {
    const run = await getRun(pipeline.pool, runId);
    expect(run?.status).toBe("FINALIZING");
    expect(run?.summary).toMatch(/^Fixed/);
    assert(run?.diffObjectKey, "expected a diff object key");
    expect(pipeline.blobs.objects.get(run.diffObjectKey)).toContain("+  return a + b;");
    await expectPersisted(runId, await transcriptFor(runId));
  }

  it("a run flows from the sandbox through Redis into Postgres", async () => {
    const { runId, token } = await pipeline.queuedRun();
    expect(await pipeline.runSandbox(runId, token)).toEqual({ kind: "done" });
    await expectCompletedRun(runId);
  }, 60_000);

  it("survives a gateway restart in the middle of a run", async () => {
    pipeline.setModelDelay(15);
    try {
      const { runId, token } = await pipeline.queuedRun();
      const sandbox = pipeline.runSandbox(runId, token);
      const restart = async () => {
        await waitFor(() => hasLiveEvent(runId, "tool.result"));
        expect((await getRun(pipeline.pool, runId))?.status).toBe("RUNNING");
        await pipeline.restartGateway();
      };
      const [outcome] = await Promise.all([sandbox, restart()]);
      expect(outcome).toEqual({ kind: "done" });
      await expectCompletedRun(runId);
    } finally {
      pipeline.setModelDelay(2);
    }
  }, 60_000);

  it("survives the persistor being down for the whole run", async () => {
    await pipeline.stopPersistor();
    const { runId, token } = await pipeline.queuedRun();
    try {
      expect(await pipeline.runSandbox(runId, token)).toEqual({ kind: "done" });
      expect(await countEvents(runId)).toBe(0);
    } finally {
      await pipeline.startPersistor();
    }
    const transcript = await transcriptFor(runId);
    await waitFor(async () => (await countEvents(runId)) === transcript.length);
  }, 60_000);

  it("a cancel reaches the sandbox", async () => {
    const { runId, token } = await pipeline.queuedRun("[mock:slow] take your time");
    const sandbox = pipeline.runSandbox(runId, token);
    const timeout = new AbortController();
    const cancel = async () => {
      await waitFor(() => hasLiveEvent(runId, "tool.call"));
      await transition(pipeline.pool, { runId, to: "CANCELLING" });
      await delay(10_000, undefined, { signal: timeout.signal });
      throw new Error("sandbox did not cancel within 10 seconds");
    };
    try {
      expect(await Promise.race([sandbox, cancel()])).toEqual({ kind: "cancelled" });
    } finally {
      timeout.abort();
    }
  }, 60_000);

  it("a refusal fails the run without a retry", async () => {
    const { runId, taskId, token } = await pipeline.queuedRun("[mock:refuse]");
    expect(await pipeline.runSandbox(runId, token)).toEqual({ kind: "failed", code: "refused" });
    expect(await getRun(pipeline.pool, runId)).toMatchObject({ status: "FAILED", errorCode: "refused" });
    const { rows } = await pipeline.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM runs WHERE task_id = $1",
      [taskId],
    );
    expect(rows[0]?.n).toBe(1);
  }, 60_000);
});

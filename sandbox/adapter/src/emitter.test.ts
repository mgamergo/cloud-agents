import type { RunEvent, SandboxToGateway } from "@ca/contracts";
import { describe, expect, it } from "vitest";
import { Emitter } from "./emitter.ts";

const RUN = "0190c2a0-0000-7000-8000-000000000001";
const log = (message: string) => ({
  type: "log" as const,
  ephemeral: false as const,
  payload: { level: "info" as const, message },
});
const delta = (d: string) => ({
  type: "message.delta" as const,
  ephemeral: true as const,
  payload: { messageId: "t1", delta: d },
});

function setup() {
  const sent: SandboxToGateway[] = [];
  const recorded: RunEvent[] = [];
  const e = new Emitter({ runId: RUN, send: (m) => sent.push(m), record: (ev) => recorded.push(ev) });
  const seqs = () => sent.flatMap((m) => (m.type === "event" ? [m.event.seq] : []));
  return { e, sent, recorded, seqs };
}

describe("Emitter", () => {
  it("numbers events 1, 2, 3 and stamps the run id", () => {
    const { e, sent } = setup();
    e.emit(log("a"));
    e.emit(delta("x"));
    e.emit(log("b"));
    expect(sent.map((m) => (m.type === "event" ? [m.event.seq, m.event.runId] : null))).toEqual([
      [1, RUN],
      [2, RUN],
      [3, RUN],
    ]);
  });

  it("keeps only persistable events for resend and for the transcript", () => {
    const { e, recorded } = setup();
    e.emit(log("a"));
    e.emit(delta("x"));
    expect(e.pending).toBe(1);
    expect(recorded.map((r) => r.seq)).toEqual([1]);
  });

  it("resends only what the gateway does not have after a reconnect", () => {
    const { e, sent, seqs } = setup();
    for (const m of ["a", "b", "c", "d"]) e.emit(log(m));
    e.ack(1);
    sent.length = 0;
    e.resume(2); // the gateway stored 2 before the socket dropped, but the ack never arrived
    expect(seqs()).toEqual([3, 4]);
    expect(e.pending).toBe(2);
  });

  it("continues numbering above what the gateway already has, after an adapter restart", () => {
    const { e, seqs } = setup();
    e.resume(40);
    e.emit(log("first event of the new process"));
    expect(seqs()).toEqual([41]);
  });

  it("drains when everything is acked, and times out otherwise", async () => {
    const { e } = setup();
    e.emit(log("a"));
    expect(await e.drain(50)).toBe(false);
    setTimeout(() => e.ack(1), 10);
    expect(await e.drain(1000)).toBe(true);
  });

  it("stops waiting for acknowledgements when cancelled", async () => {
    const { e } = setup();
    for (let i = 0; i < 5001; i++) e.emit(log("unacked"));
    const ac = new AbortController();
    const pending = e.backpressure(ac.signal);
    ac.abort();
    await pending;
  }, 1000);
});

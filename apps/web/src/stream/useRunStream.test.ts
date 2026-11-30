import { type RunEvent, SSE_EVENTS } from "@ca/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { subscribeRunStream } from "./useRunStream";

const runId = "b32a32c9-53fc-43d7-b742-33f98bb91c33";
const sources: TestEventSource[] = [];

class TestEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly url: string;
  readyState = TestEventSource.CONNECTING;

  constructor(url: string) {
    super();
    this.url = url;
    sources.push(this);
  }

  close() {
    this.readyState = TestEventSource.CLOSED;
  }

  open() {
    this.readyState = TestEventSource.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  fail(permanent: boolean) {
    this.readyState = permanent ? TestEventSource.CLOSED : TestEventSource.CONNECTING;
    this.dispatchEvent(new Event("error"));
  }

  message(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

function event(seq: number): RunEvent {
  return {
    runId,
    seq,
    ts: "2026-11-28T08:00:00.000Z",
    type: "log",
    ephemeral: false,
    payload: { level: "info", message: "m" },
  };
}

function streamAt(index: number): TestEventSource {
  const source = sources[index];
  if (!source) throw new Error(`missing stream at index ${index}`);
  return source;
}

const queryClient = new QueryClient();
const fetchSession = vi.fn();
const requestFrame = vi.fn<() => number>();
const cancelFrame = vi.fn();
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  sources.length = 0;
  fetchSession.mockImplementation(async () => Response.json({ id: "dev:viewer", name: "Viewer" }));
  requestFrame.mockReturnValue(1);
  vi.stubGlobal("EventSource", TestEventSource);
  vi.stubGlobal("fetch", fetchSession);
  vi.stubGlobal("requestAnimationFrame", requestFrame);
  vi.stubGlobal("cancelAnimationFrame", cancelFrame);
});

afterEach(() => {
  stop();
  queryClient.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("reopens a permanently closed stream at the last received event and stops after end", async () => {
  const dispatch = vi.fn();
  const setReconnecting = vi.fn();
  stop = subscribeRunStream({ runId, queryClient, dispatch, setReconnecting });
  const first = streamAt(0);
  first.message(SSE_EVENTS.runEvent, event(1));
  first.fail(true);

  expect(setReconnecting).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(999);
  expect(sources).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);

  const second = streamAt(1);
  expect(second.url).toBe(`/v1/runs/${runId}/stream?after=1`);
  second.open();
  expect(setReconnecting).toHaveBeenLastCalledWith(false);
  second.message(SSE_EVENTS.runEvent, event(1));
  second.message(SSE_EVENTS.runEvent, event(2));
  second.message(SSE_EVENTS.end, {});
  second.fail(true);
  await vi.advanceTimersByTimeAsync(30_000);

  expect(second.readyState).toBe(TestEventSource.CLOSED);
  expect(sources).toHaveLength(2);
  expect(dispatch.mock.calls).toEqual([
    [{ kind: "events", events: [event(1), event(2)] }],
    [{ kind: "end" }],
  ]);
});

it("leaves a connecting EventSource to the browser", async () => {
  const setReconnecting = vi.fn();
  stop = subscribeRunStream({ runId, queryClient, dispatch: vi.fn(), setReconnecting });
  const source = streamAt(0);
  source.fail(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sources).toHaveLength(1);
  expect(source.readyState).toBe(TestEventSource.CONNECTING);
  expect(setReconnecting).toHaveBeenLastCalledWith(true);
  source.open();
  expect(setReconnecting).toHaveBeenLastCalledWith(false);
});

it("stops retrying a closed stream after session expiry", async () => {
  fetchSession.mockResolvedValue(new Response(null, { status: 401 }));
  stop = subscribeRunStream({ runId, queryClient, dispatch: vi.fn(), setReconnecting: vi.fn() });
  streamAt(0).fail(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sources).toHaveLength(1);
  expect(fetchSession).toHaveBeenCalledTimes(1);
});

it("flushes bounded batches without animation frames and drains the final batch on end", () => {
  const dispatch = vi.fn();
  stop = subscribeRunStream({ runId, queryClient, dispatch, setReconnecting: vi.fn() });
  const source = streamAt(0);

  const batch = Array.from({ length: 500 }, (_, index) => event(index + 1));
  for (const item of batch) source.message(SSE_EVENTS.runEvent, item);
  expect(requestFrame).toHaveBeenCalledTimes(1);
  expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ kind: "events", events: batch });

  const final = event(501);
  source.message(SSE_EVENTS.runEvent, final);
  source.message(SSE_EVENTS.end, {});
  expect(cancelFrame).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenNthCalledWith(2, { kind: "events", events: [final] });
  expect(dispatch).toHaveBeenNthCalledWith(3, { kind: "end" });
});

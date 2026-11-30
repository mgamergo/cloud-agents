import type { StatusChange } from "@ca/contracts";
import { expect, it, vi } from "vitest";
import type { StatusListener } from "../live/status-bus.ts";
import { watchStatuses } from "./stream.ts";

const queued: StatusChange = { runId: "run", taskId: "task", status: "QUEUED" };
const provisioning: StatusChange = { ...queued, status: "PROVISIONING" };
const failed: StatusChange = { ...queued, status: "FAILED" };

function deferredSnapshot() {
  let resolve: (changes: StatusChange[]) => void = () => {};
  const promise = new Promise<StatusChange[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function watch(snapshot: () => Promise<StatusChange[]>, read: (id: string) => Promise<StatusChange>) {
  let change: StatusListener | undefined;
  let reconnect: (() => void) | undefined;
  const send = vi.fn();
  const fail = vi.fn();
  const publishing = watchStatuses({
    channel: { closed: false, onClose: vi.fn() },
    bus: {
      onReconnect(listener) {
        reconnect = listener;
        return vi.fn();
      },
    },
    subscribe(listener) {
      change = listener;
      return vi.fn();
    },
    snapshot,
    read,
    send,
    fail,
  });
  return {
    send,
    fail,
    publishing,
    notify: (status: StatusChange) => change?.(status),
    reconnect: () => reconnect?.(),
  };
}

it("reads current state for a notification queued during a newer snapshot", async () => {
  const snapshot = deferredSnapshot();
  const read = vi.fn(async () => failed);
  const stream = watch(() => snapshot.promise, read);
  stream.notify(provisioning);
  snapshot.resolve([failed]);
  await stream.publishing;

  expect(stream.send.mock.calls).toEqual([[failed], [failed]]);
  expect(read).toHaveBeenCalledWith(failed.runId);
  expect(stream.fail).not.toHaveBeenCalled();
});

it("keeps a queued terminal notification through another reconnect snapshot", async () => {
  const snapshot = deferredSnapshot();
  const read = vi.fn(async () => failed);
  const snapshots = vi
    .fn<() => Promise<StatusChange[]>>()
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(snapshot.promise)
    .mockResolvedValueOnce([]);
  const stream = watch(snapshots, read);
  await stream.publishing;
  stream.reconnect();
  stream.notify(failed);
  stream.reconnect();
  snapshot.resolve([]);

  await vi.waitFor(() => expect(stream.send).toHaveBeenCalledExactlyOnceWith(failed));
  expect(snapshots).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledExactlyOnceWith(failed.runId);
  expect(stream.fail).not.toHaveBeenCalled();
});

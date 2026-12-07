import { StatusChange } from "@ca/contracts";
import { PostgresListener } from "@ca/db";
import type { Logger } from "@ca/server-kit";
import { z } from "zod";

const Notification = StatusChange.extend({ ownerId: z.string() });

export type StatusListener = (change: StatusChange) => void;

function subscribe(
  listeners: Map<string, Set<StatusListener>>,
  key: string,
  listener: StatusListener,
): () => void {
  const group = listeners.get(key) ?? new Set<StatusListener>();
  group.add(listener);
  listeners.set(key, group);
  return () => {
    if (group.delete(listener) && group.size === 0) listeners.delete(key);
  };
}

/** Shares one LISTEN connection between run and owner subscribers. */
export class StatusBus {
  private readonly listener: PostgresListener;
  private readonly runs = new Map<string, Set<StatusListener>>();
  private readonly owners = new Map<string, Set<StatusListener>>();
  private readonly reconnectListeners = new Set<() => void>();
  constructor(databaseUrl: string, log: Logger) {
    this.listener = new PostgresListener({
      databaseUrl,
      name: "api-status",
      channels: ["run_status"],
      log,
      onNotify: (_, payload) => this.notify(payload),
      onSubscribed: (reconnecting) => {
        if (reconnecting) {
          for (const fn of this.reconnectListeners) fn();
        }
      },
    });
  }

  start(): Promise<void> {
    return this.listener.start();
  }

  stop(): Promise<void> {
    return this.listener.stop();
  }

  onRun(runId: string, fn: StatusListener): () => void {
    return subscribe(this.runs, runId, fn);
  }

  onOwner(ownerId: string, fn: StatusListener): () => void {
    return subscribe(this.owners, ownerId, fn);
  }

  get isSubscribed(): boolean {
    return this.listener.isSubscribed;
  }

  onReconnect(fn: () => void): () => void {
    this.reconnectListeners.add(fn);
    return () => {
      this.reconnectListeners.delete(fn);
    };
  }

  private notify(payload: string): void {
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      return;
    }
    const parsed = Notification.safeParse(value);
    if (!parsed.success) return;
    const { ownerId, ...change } = parsed.data;
    for (const fn of this.runs.get(change.runId) ?? []) fn(change);
    for (const fn of this.owners.get(ownerId) ?? []) fn(change);
  }
}

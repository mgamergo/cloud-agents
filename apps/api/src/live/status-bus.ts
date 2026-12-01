import { StatusChange } from "@ca/contracts";
import type { Logger } from "@ca/server-kit";
import pg from "pg";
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
  private readonly databaseUrl: string;
  private readonly log: Logger;
  private readonly runs = new Map<string, Set<StatusListener>>();
  private readonly owners = new Map<string, Set<StatusListener>>();
  private readonly reconnectListeners = new Set<() => void>();
  private client?: pg.Client;
  private reconnectTimer?: NodeJS.Timeout;
  private attempted = false;
  private stopped = false;

  constructor(databaseUrl: string, log: Logger) {
    this.databaseUrl = databaseUrl;
    this.log = log;
  }

  async start(): Promise<void> {
    if (this.stopped || this.client || this.reconnectTimer) return;
    const reconnecting = this.attempted;
    this.attempted = true;
    const client = new pg.Client({
      connectionString: this.databaseUrl,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    this.client = client;
    const reconnect = (err?: unknown) => {
      if (this.stopped || this.client !== client) return;
      this.client = undefined;
      this.log.warn({ err }, "status listener disconnected");
      void client.end().catch((closeErr: unknown) => {
        this.log.warn({ err: closeErr }, "status listener close failed");
      });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.start();
      }, 1000).unref();
    };

    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", ({ channel, payload }) => {
      if (this.client === client && !this.stopped && channel === "run_status" && payload) {
        this.notify(payload);
      }
    });
    try {
      await client.connect();
      await client.query("LISTEN run_status");
    } catch (err) {
      reconnect(err);
      return;
    }
    if (this.client !== client || this.stopped) return;
    if (reconnecting) {
      for (const fn of this.reconnectListeners) fn();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    await this.client?.end();
    this.client = undefined;
  }

  onRun(runId: string, fn: StatusListener): () => void {
    return subscribe(this.runs, runId, fn);
  }

  onOwner(ownerId: string, fn: StatusListener): () => void {
    return subscribe(this.owners, ownerId, fn);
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

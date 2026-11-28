import type { Logger } from "@ca/server-kit";
import pg from "pg";

/** A run notification from Postgres. */
export type Notification = {
  channel: "run_queued" | "run_cancel" | "run_finalize" | "run_status";
  runId: string;
};

const CHANNELS: readonly Notification["channel"][] = [
  "run_queued",
  "run_cancel",
  "run_finalize",
  "run_status",
];

function parseNotification(channel: string, payload: string): Notification | undefined {
  switch (channel) {
    case "run_queued":
    case "run_cancel":
    case "run_finalize":
      return { channel, runId: payload };
    case "run_status": {
      try {
        const value: unknown = JSON.parse(payload);
        if (
          typeof value === "object" &&
          value !== null &&
          "runId" in value &&
          typeof value.runId === "string"
        ) {
          return { channel, runId: value.runId };
        }
      } catch {
        return undefined;
      }
    }
  }
}

/** Subscribes on one connection and reports reconnects because Postgres never replays notifications. */
export class NotificationListener {
  private readonly databaseUrl: string;
  private readonly log: Logger;
  private readonly onNotify: (notification: Notification) => void;
  private readonly onReconnect: () => void;
  private client?: pg.Client;
  private stopped = false;
  private subscribed = false;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(
    databaseUrl: string,
    log: Logger,
    onNotify: (n: Notification) => void,
    onReconnect: () => void,
  ) {
    this.databaseUrl = databaseUrl;
    this.log = log;
    this.onNotify = onNotify;
    this.onReconnect = onReconnect;
  }

  /** Opens the connection and subscribes to all run channels. */
  async start(): Promise<void> {
    if (this.stopped || this.client || this.reconnectTimer) return;
    const client = new pg.Client({ connectionString: this.databaseUrl });
    this.client = client;
    const reconnect = (err?: unknown) => {
      if (this.stopped || this.client !== client) return;
      this.client = undefined;
      this.log.warn({ err }, "orchestrator listener disconnected");
      void client.end().catch((closeErr: unknown) => {
        this.log.warn({ err: closeErr }, "orchestrator listener close failed");
      });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.start();
      }, 1000).unref();
    };
    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", ({ channel, payload }) => {
      if (this.stopped || this.client !== client || !payload) return;
      const notification = parseNotification(channel, payload);
      if (notification) this.onNotify(notification);
    });
    try {
      await client.connect();
      for (const channel of CHANNELS) await client.query(`LISTEN ${channel}`);
      if (this.stopped || this.client !== client) return;
      if (this.subscribed) this.onReconnect();
      this.subscribed = true;
    } catch (err) {
      reconnect(err);
    }
  }

  /** Closes the connection and cancels any pending retry. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    await this.client?.end();
    this.client = undefined;
  }
}

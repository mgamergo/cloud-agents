import type { Logger } from "@ca/server-kit";
import pg from "pg";

/** Listens for run_cancel notifications and reconnects when the connection is lost. */
export class CancelListener {
  private readonly databaseUrl: string;
  private readonly log: Logger;
  private readonly onCancel: (runId: string) => void;
  private readonly onSubscribed: () => void;
  private client?: pg.Client;
  private stopped = false;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(databaseUrl: string, log: Logger, onCancel: (runId: string) => void, onSubscribed: () => void) {
    this.databaseUrl = databaseUrl;
    this.log = log;
    this.onCancel = onCancel;
    this.onSubscribed = onSubscribed;
  }

  async start(): Promise<void> {
    if (this.stopped || this.client || this.reconnectTimer) return;
    const client = new pg.Client({ connectionString: this.databaseUrl });
    this.client = client;
    const reconnect = (err?: unknown) => {
      if (this.stopped || this.client !== client) return;
      this.client = undefined;
      this.log.warn({ err }, "cancel listener disconnected");
      void client.end().catch((closeErr: unknown) => {
        this.log.warn({ err: closeErr }, "cancel listener close failed");
      });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.start();
      }, 1000).unref();
    };
    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", (notification) => {
      if (notification.payload) this.onCancel(notification.payload);
    });
    try {
      await client.connect();
      await client.query("LISTEN run_cancel");
      this.onSubscribed();
    } catch (err) {
      reconnect(err);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    await this.client?.end();
    this.client = undefined;
  }
}

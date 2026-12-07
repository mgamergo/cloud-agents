import pg from "pg";

const STOP_TIMEOUT_MS = 3000;

type ListenerLog = {
  warn(fields: object, message: string): void;
  info(fields: object, message: string): void;
};

type ListenerOptions = {
  databaseUrl: string;
  name: string;
  channels: readonly string[];
  log: ListenerLog;
  onNotify(channel: string, payload: string): void;
  onSubscribed(reconnecting: boolean): void;
};

export class PostgresListener {
  private readonly options: ListenerOptions;
  private client?: pg.Client;
  private reconnectTimer?: NodeJS.Timeout;
  private retryMs = 1000;
  private subscribed = false;
  private attempted = false;
  private stopped = false;

  constructor(options: ListenerOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.stopped || this.client || this.reconnectTimer) return;
    const { databaseUrl, name, channels, log, onNotify, onSubscribed } = this.options;
    const reconnecting = this.attempted;
    this.attempted = true;
    const client = new pg.Client({
      connectionString: databaseUrl,
      application_name: name,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    this.client = client;
    const reconnect = (err?: unknown) => {
      if (this.stopped || this.client !== client) return;
      this.subscribed = false;
      this.client = undefined;
      const retryInMs = this.retryMs;
      this.retryMs = Math.min(10_000, retryInMs * 2);
      log.warn({ err, listener: name, retryInMs }, "postgres listener disconnected; retrying");
      void client.end().catch((closeErr: unknown) => {
        log.warn({ err: closeErr, listener: name }, "postgres listener close failed");
      });
      // A running subscription must outlive the disconnected socket.
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.start();
      }, retryInMs);
    };

    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", ({ channel, payload }) => {
      if (!this.stopped && this.client === client && payload) onNotify(channel, payload);
    });
    try {
      await client.connect();
      for (const channel of channels) {
        if (this.stopped || this.client !== client) return;
        await client.query(`LISTEN ${pg.escapeIdentifier(channel)}`);
      }
      if (this.stopped || this.client !== client) return;
      this.retryMs = 1000;
      if (reconnecting) log.info({ listener: name }, "postgres listener reconnected");
      this.subscribed = true;
      onSubscribed(reconnecting);
    } catch (err) {
      reconnect(err);
    }
  }

  get isSubscribed(): boolean {
    return this.subscribed && !this.stopped;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.subscribed = false;
    clearTimeout(this.reconnectTimer);
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    // end() waits for the server to close its side, which an unresponsive server never does.
    const deadline = setTimeout(() => client.connection.stream.destroy(), STOP_TIMEOUT_MS);
    try {
      await client.end();
    } catch {
      // A destroyed socket rejects end(); the connection is gone either way.
    } finally {
      clearTimeout(deadline);
    }
  }
}

import { PostgresListener } from "@ca/db";
import type { Logger } from "@ca/server-kit";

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

export function listenForRuns(
  databaseUrl: string,
  log: Logger,
  onNotify: (n: Notification) => void,
  onReconnect: () => void,
): PostgresListener {
  return new PostgresListener({
    databaseUrl,
    name: "orchestrator-runs",
    channels: CHANNELS,
    log,
    onNotify: (channel, payload) => {
      const notification = parseNotification(channel, payload);
      if (notification) onNotify(notification);
    },
    onSubscribed: (reconnecting) => {
      if (reconnecting) onReconnect();
    },
  });
}

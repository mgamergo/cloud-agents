import { pino } from "pino";
import { activeTraceContext } from "./telemetry.ts";

export type Logger = pino.Logger;

/** Field names that hold credentials, redacted at the root and one level down. */
const SECRET_KEYS = [
  "ANTHROPIC_API_KEY",
  "RUN_TOKEN",
  "authorization",
  "cookie",
  "token",
  "privateKey",
  "password",
];
const SECRET_HEADERS = ['["authorization"]', '["cookie"]', '["x-api-key"]'];

/** JSON logs to stdout. Every service names itself; per-run loggers add run_id via `log.child({ runId })`. */
export function createLogger(service: string, destination?: pino.DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    level: process.env.LOG_LEVEL ?? "info",
    base: { service },
    mixin: () => activeTraceContext() ?? {},
    timestamp: pino.stdTimeFunctions.isoTime,
    // Defence in depth: never print these even if someone logs a whole config or request object.
    // Pino matches explicit paths, so nested header objects need their own entries.
    redact: {
      paths: [
        ...SECRET_KEYS,
        ...SECRET_KEYS.map((k) => `*.${k}`),
        ...SECRET_HEADERS.flatMap((h) => [`headers${h}`, `req.headers${h}`]),
      ],
      censor: "[redacted]",
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

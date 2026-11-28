import { pino } from "pino";

export type Logger = pino.Logger;

/** JSON logs to stdout. Every service names itself; per-run loggers add run_id via `log.child({ runId })`. */
export function createLogger(service: string): Logger {
  return pino({
    level: process.env.LOG_LEVEL ?? "info",
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Defence in depth: never print these even if someone logs a whole config or request object.
    redact: {
      paths: ["*.ANTHROPIC_API_KEY", "*.authorization", "*.cookie", "*.token", "*.RUN_TOKEN", "*.privateKey"],
      censor: "[redacted]",
    },
  });
}

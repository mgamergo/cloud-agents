import type { Logger } from "./log.ts";

type Hook = () => Promise<void> | void;

/**
 * Registers SIGTERM/SIGINT handlers that run cleanup hooks in reverse registration order (last opened,
 * first closed), then exit. A second signal, or a hook that hangs past the timeout, forces exit.
 */
export function onShutdown(log: Logger, timeoutMs = 25_000) {
  const hooks: Hook[] = [];
  let stopping = false;
  const run = async (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info({ signal }, "shutting down");
    // Referenced on purpose: an unreferenced watchdog would let Node exit before slow hooks finish.
    setTimeout(() => {
      log.error("shutdown timed out");
      process.exit(1);
    }, timeoutMs);
    for (const hook of hooks.reverse()) {
      try {
        await hook();
      } catch (err) {
        log.error({ err }, "shutdown hook failed");
      }
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void run("SIGTERM"));
  process.on("SIGINT", () => void run("SIGINT"));
  return {
    add(hook: Hook) {
      hooks.push(hook);
    },
    get stopping() {
      return stopping;
    },
  };
}

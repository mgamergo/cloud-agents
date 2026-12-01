import type { Server } from "node:http";

export async function drainHttp(server: Server, graceMs = 8_000): Promise<void> {
  const timer = setTimeout(() => server.closeAllConnections(), graceMs).unref();
  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  } finally {
    clearTimeout(timer);
  }
}

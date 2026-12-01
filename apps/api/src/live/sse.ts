import type { FastifyReply, FastifyRequest } from "fastify";

const MAX_PENDING_BYTES = 1024 * 1024;
const SHUTDOWN_GRACE_MS = 2000;

export type SseChannel = {
  send(event: string, data: unknown, id?: number): void;
  comment(text: string): void;
  close(): void;
  abort(): void;
  shutdown(): Promise<void>;
  readonly closed: boolean;
  readonly finished: Promise<void>;
  onClose(fn: () => void): void;
  waitForDrain(): Promise<void> | undefined;
};

/** Takes over the raw response for server-sent events. */
export function openSse(reply: FastifyReply, request: FastifyRequest): SseChannel {
  reply.hijack();
  const response = reply.raw;
  const socket = response.socket;
  // Application cleanup can happen before Node finishes writing the response.
  const finished = new Promise<void>((resolve) => {
    function done(): void {
      response.off("finish", done);
      response.off("close", done);
      resolve();
    }
    response.once("finish", done);
    response.once("close", done);
    if (response.writableFinished || response.destroyed) done();
  });
  const callbacks = new Set<() => void>();
  let closed = false;
  const ping = setInterval(() => channel.comment("ping"), 15_000).unref();
  function markClosed(): void {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    request.raw.off("close", markClosed);
    response.off("close", markClosed);
    for (const fn of callbacks) fn();
    callbacks.clear();
  }

  function disconnect(): void {
    markClosed();
    response.destroy();
  }

  function write(frame: string): void {
    if (closed) return;
    // A slow viewer can resume from the last ID its client actually received.
    if (response.writableLength >= MAX_PENDING_BYTES) {
      disconnect();
      return;
    }
    response.write(frame);
  }

  const channel: SseChannel = {
    send(event, data, id) {
      if (closed) return;
      const idLine = id === undefined ? "" : `id: ${id}\n`;
      write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    comment(text) {
      write(`: ${text}\n\n`);
    },
    close() {
      if (closed) return;
      markClosed();
      response.end();
    },
    abort: disconnect,
    async shutdown() {
      const deadline = setTimeout(() => socket?.destroy(), SHUTDOWN_GRACE_MS).unref();
      try {
        channel.close();
        await finished;
      } finally {
        clearTimeout(deadline);
      }
    },
    get closed() {
      return closed;
    },
    finished,
    onClose(fn) {
      if (closed) fn();
      else callbacks.add(fn);
    },
    waitForDrain() {
      if (closed || !response.writableNeedDrain) return;
      return new Promise((resolve) => {
        const timeout = setTimeout(disconnect, 15_000).unref();
        function done(): void {
          clearTimeout(timeout);
          callbacks.delete(done);
          response.off("drain", done);
          resolve();
        }
        callbacks.add(done);
        response.once("drain", done);
      });
    },
  };
  request.raw.once("close", markClosed);
  response.once("close", markClosed);
  if (response.destroyed) {
    markClosed();
    return channel;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  response.write("retry: 3000\n\n");
  return channel;
}

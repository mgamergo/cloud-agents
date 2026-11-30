import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { openSse, type SseChannel } from "./sse.ts";

it("destroys an SSE socket that cannot finish after the channel closes", async () => {
  const app = Fastify();
  let channel: SseChannel | undefined;
  app.get("/", (request, reply) => {
    channel = openSse(reply, request);
    vi.spyOn(reply.raw, "end").mockImplementation(() => reply.raw);
  });
  app.addHook("preClose", async () => {
    await channel?.shutdown();
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  try {
    const response = await fetch(url, { signal: controller.signal });
    expect(response.headers.get("cache-control")).toMatch(/\bno-store\b/);
    const reader = response.body?.getReader();
    if (!channel || !reader) throw new Error("SSE stream did not open");
    const cleanedUp = vi.fn();
    const finished = vi.fn();
    channel.onClose(cleanedUp);
    void channel.finished.then(finished);
    expect((await reader.read()).done).toBe(false);

    channel.close();
    expect(cleanedUp).toHaveBeenCalledTimes(1);
    expect(finished).not.toHaveBeenCalled();

    const disconnected = expect(reader.read()).rejects.toThrow();
    await app.close();
    await disconnected;
    expect(finished).toHaveBeenCalledTimes(1);
    expect(cleanedUp).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
    await app.close();
  }
}, 8000);

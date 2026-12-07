import { performance } from "node:perf_hooks";
import type { FastifyReply } from "fastify";
import { sendError } from "./errors.ts";

export const DEFAULT_WRITES_PER_MINUTE = 60;
export const DEFAULT_SSE_PER_OWNER = 8;
const WINDOW_MS = 60_000;

export function writeLimiter(limit: number, now = () => performance.now()) {
  const windows = new Map<string, { expires: number; used: number }>();
  let nextSweep = 0;
  return (ownerId: string): number | undefined => {
    const time = now();
    if (time >= nextSweep) {
      for (const [id, window] of windows) {
        if (window.expires <= time) windows.delete(id);
      }
      nextSweep = time + WINDOW_MS;
    }

    const window = windows.get(ownerId);
    if (!window || window.expires <= time) {
      windows.set(ownerId, { expires: time + WINDOW_MS, used: 1 });
    } else {
      if (window.used >= limit) return Math.ceil((window.expires - time) / 1000);
      window.used++;
    }
  };
}

export type WriteLimiter = ReturnType<typeof writeLimiter>;

export function refuseLimitedWrite(
  reply: FastifyReply,
  limiter: WriteLimiter,
  ownerId: string,
  onLimited?: () => void,
) {
  const retryAfter = limiter(ownerId);
  if (retryAfter === undefined) return;
  onLimited?.();
  return sendError(reply.header("Retry-After", retryAfter), "rate_limited", "too many write requests");
}

export function connectionLimiter(limit: number) {
  const counts = new Map<string, number>();
  return (ownerId: string): (() => void) | undefined => {
    const count = counts.get(ownerId) ?? 0;
    if (count >= limit) return;
    counts.set(ownerId, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = counts.get(ownerId) ?? 0;
      if (current > 1) counts.set(ownerId, current - 1);
      else counts.delete(ownerId);
    };
  };
}

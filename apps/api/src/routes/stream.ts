import type { RunEvent, RunStatus, StatusChange } from "@ca/contracts";
import { isTerminal, SSE_EVENTS } from "@ca/contracts";
import type { Pool } from "@ca/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticatedUser } from "../auth.ts";
import { sendError } from "../errors.ts";
import { connectionLimiter } from "../limits.ts";
import type { SseChannel } from "../live/sse.ts";
import { openSse } from "../live/sse.ts";
import type { StatusBus, StatusListener } from "../live/status-bus.ts";
import type { RunTailer } from "../live/tailer.ts";
import type { ApiMetrics } from "../metrics.ts";
import { eventsPage, getOwnedRun, getTask } from "../queries.ts";

const RunParams = z.object({ id: z.uuid() });
const StreamQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0) });
const IDLE_MS = 1500;
const TERMINAL_WAIT_MS = 30_000;
const DASHBOARD_TERMINAL_LIMIT = 10_000;

type StreamDeps = { pool: Pool; tailer: RunTailer; bus: StatusBus; perOwner: number; metrics?: ApiMetrics };

export function watchStatuses({
  channel,
  bus,
  subscribe,
  snapshot,
  resync,
  read,
  send,
  fail,
}: {
  channel: Pick<SseChannel, "closed" | "onClose">;
  bus: Pick<StatusBus, "onReconnect">;
  subscribe: (listener: StatusListener) => () => void;
  snapshot: () => Promise<StatusChange[]>;
  resync?: () => void;
  read: (runId: string) => Promise<StatusChange | undefined>;
  send: (change: StatusChange) => void;
  fail: (err: unknown) => void;
}): Promise<void> {
  const pending = new Set<string>();
  let needsSnapshot = true;
  let publishing = false;

  // Serialize snapshots and fresh reads so query completion order can't roll back a status.
  async function publish(): Promise<void> {
    if (publishing) return;
    publishing = true;
    try {
      while (!channel.closed) {
        if (needsSnapshot) {
          needsSnapshot = false;
          const changes = await snapshot();
          if (channel.closed) return;
          for (const change of changes) send(change);
        } else {
          const runId = pending.values().next().value;
          if (runId === undefined) return;
          pending.delete(runId);
          const change = await read(runId);
          if (channel.closed) return;
          if (change) send(change);
        }
      }
    } catch (err) {
      fail(err);
    } finally {
      publishing = false;
    }
  }

  const unsubscribe = subscribe(({ runId }) => {
    pending.add(runId);
    void publish();
  });
  const unsubscribeReconnect = bus.onReconnect(() => {
    resync?.();
    needsSnapshot = true;
    void publish();
  });
  channel.onClose(() => {
    unsubscribe();
    unsubscribeReconnect();
  });
  return publish();
}

export function registerStreamRoutes(
  app: FastifyInstance,
  { pool, tailer, bus, perOwner, metrics }: StreamDeps,
): void {
  const acquire = connectionLimiter(perOwner);
  const channels = new Set<SseChannel>();
  let closing = false;
  // Fastify waits for active responses before running onClose.
  app.addHook("preClose", async () => {
    closing = true;
    await Promise.all(Array.from(channels, (channel) => channel.shutdown()));
  });

  function openChannel(
    reply: FastifyReply,
    request: FastifyRequest,
    release: () => void,
    kind: "run" | "task" | "dashboard",
  ): SseChannel {
    let channel: SseChannel;
    try {
      channel = openSse(reply, request);
    } catch (err) {
      release();
      throw err;
    }
    metrics?.sseConnections.inc({ kind });
    channels.add(channel);
    void channel.finished.then(() => {
      metrics?.sseConnections.dec({ kind });
      channels.delete(channel);
      release();
    });
    if (closing) void channel.shutdown();
    return channel;
  }

  async function currentStatus(ownerId: string, runId: string): Promise<StatusChange | undefined> {
    const current = await getOwnedRun(pool, ownerId, runId);
    if (current) return { runId: current.id, taskId: current.taskId, status: current.status };
  }

  app.get("/v1/runs/:id/stream", async (request, reply) => {
    const { id: ownerId, expiresAt } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const run = await getOwnedRun(pool, ownerId, id);
    if (!run) return sendError(reply, "not_found", "run not found");

    const lastEventId = Number(request.headers["last-event-id"]);
    let last =
      Number.isSafeInteger(lastEventId) && lastEventId >= 0
        ? lastEventId
        : StreamQuery.parse(request.query).after;

    const release = acquire(ownerId);
    if (!release) {
      metrics?.rateLimited.inc({ kind: "sse" });
      return sendError(reply.header("Retry-After", 3), "rate_limited", "too many open event streams");
    }
    const channel = openChannel(reply, request, release, "run");
    const sub = tailer.watch(run.id, last, () => {
      metrics?.tailerOverflows.inc();
      channel.abort();
    });
    let latestStatus = run.status;
    let terminalDeadline = isTerminal(run.status) ? Date.now() + TERMINAL_WAIT_MS : undefined;
    let replaying = true;
    let idleTimer: NodeJS.Timeout | undefined;

    function scheduleEnd(): void {
      clearTimeout(idleTimer);
      if (replaying || channel.closed || terminalDeadline === undefined) return;
      const deadline = terminalDeadline;
      const timer = setTimeout(
        () => void checkEnd(timer, deadline).catch(fail),
        Math.max(0, Math.min(IDLE_MS, deadline - Date.now())),
      ).unref();
      idleTimer = timer;
    }

    async function checkEnd(timer: NodeJS.Timeout, deadline: number): Promise<void> {
      const current = await getOwnedRun(pool, ownerId, id);
      if (channel.closed || idleTimer !== timer) return;
      if (!current) {
        channel.close();
        return;
      }
      if (isTerminal(current.status)) {
        // Progress is batched, so the newest event can already be in either store.
        const [{ rows }, liveSeq] = await Promise.all([
          pool.query<{ seq: number | null }>("SELECT max(seq) AS seq FROM run_events WHERE run_id = $1", [
            id,
          ]),
          tailer.latestSeq(id),
        ]);
        if (channel.closed || idleTimer !== timer) return;
        if (last >= Math.max(current.lastEventSeq, rows[0]?.seq ?? 0, liveSeq)) {
          channel.send(SSE_EVENTS.end, {});
          channel.close();
          return;
        }
      }
      if (Date.now() >= deadline) channel.close();
      else scheduleEnd();
    }

    function sendEvent(event: RunEvent): void {
      if (channel.closed || event.seq <= last) return;
      last = event.seq;
      channel.send(SSE_EVENTS.runEvent, event, event.seq);
      scheduleEnd();
    }

    function sendStatus(change: StatusChange): void {
      const changed = latestStatus !== change.status;
      latestStatus = change.status;
      channel.send(SSE_EVENTS.status, change);
      if (changed) {
        terminalDeadline = isTerminal(latestStatus)
          ? (terminalDeadline ?? Date.now() + TERMINAL_WAIT_MS)
          : undefined;
        scheduleEnd();
      }
    }

    async function readStatus(runId: string): Promise<StatusChange | undefined> {
      const status = await currentStatus(ownerId, runId);
      if (!status) channel.close();
      return status;
    }

    function fail(err: unknown): void {
      if (channel.closed) return;
      request.log.warn({ err, runId: id }, "run stream failed");
      channel.close();
    }

    const expiry = setTimeout(channel.close, Math.max(0, expiresAt - Date.now())).unref();
    channel.onClose(() => {
      sub.close();
      clearTimeout(idleTimer);
      clearTimeout(expiry);
    });
    if (channel.closed) return;

    async function readHistory(before?: number): Promise<RunEvent[]> {
      const history: RunEvent[] = [];
      let after: number | null = last;
      while (after !== null && !channel.closed) {
        const page = await eventsPage(pool, ownerId, id, after, 500, before);
        if (!page) {
          channel.close();
          break;
        }
        history.push(...page.items);
        after = page.nextAfter;
      }
      return history;
    }

    try {
      await watchStatuses({
        channel,
        bus,
        subscribe: (listener) => bus.onRun(run.id, listener),
        snapshot: async () => {
          const status = await readStatus(id);
          return status ? [status] : [];
        },
        read: readStatus,
        send: sendStatus,
        fail,
      });
      const history = await readHistory();
      if (channel.closed) return;

      // Take the Redis snapshot after history so an initially empty stream still captures concurrent
      // writes. If persistence lags beyond the retained window, trimmed durable events are unavailable
      // until the persistor catches up.
      const backlog = await sub.backlog();
      const windowStart = backlog[0]?.seq;
      // Entries may have reached Postgres and been trimmed since the first history read.
      if (windowStart !== undefined && windowStart > last + 1 && !channel.closed) {
        history.push(...(await readHistory(windowStart)));
      }
      if (channel.closed) return;
      await sub.flush(sendEvent, channel.waitForDrain, history);
      replaying = false;
      scheduleEnd();
    } catch (err) {
      fail(err);
    }
  });

  // One browser connection multiplexes every run of a fan-out task. Four per-run streams would spend
  // half of the default per-owner SSE budget on a single task page.
  app.get("/v1/tasks/:id/stream", async (request, reply) => {
    const { id: ownerId, expiresAt } = authenticatedUser(request);
    const { id: taskId } = z.object({ id: z.uuid() }).parse(request.params);
    const task = await getTask(pool, ownerId, taskId);
    if (!task) return sendError(reply, "not_found", "task not found");

    const release = acquire(ownerId);
    if (!release) {
      metrics?.rateLimited.inc({ kind: "sse" });
      return sendError(reply.header("Retry-After", 3), "rate_limited", "too many open event streams");
    }
    const channel = openChannel(reply, request, release, "task");
    const expiry = setTimeout(channel.close, Math.max(0, expiresAt - Date.now())).unref();
    const subscriptions = new Map<string, ReturnType<RunTailer["watch"]>>();
    const pumping = new Set<string>();
    const latest = new Map<string, number>();
    channel.onClose(() => {
      clearTimeout(expiry);
      for (const sub of subscriptions.values()) sub.close();
    });
    if (channel.closed) return;

    const sendEvent = (event: RunEvent): void => {
      if (channel.closed || event.seq <= (latest.get(event.runId) ?? 0)) return;
      latest.set(event.runId, event.seq);
      channel.send(SSE_EVENTS.runEvent, event);
    };

    async function pump(runId: string): Promise<void> {
      const sub = tailer.watch(runId, 0, () => {
        metrics?.tailerOverflows.inc();
        channel.abort();
      });
      subscriptions.set(runId, sub);
      const history: RunEvent[] = [];
      let after: number | null = 0;
      while (after !== null && !channel.closed) {
        const page = await eventsPage(pool, ownerId, runId, after, 500);
        if (!page) break;
        history.push(...page.items);
        after = page.nextAfter;
      }
      if (!channel.closed) await sub.flush(sendEvent, channel.waitForDrain, history);
    }

    function ensurePump(runId: string): void {
      if (pumping.has(runId) || channel.closed) return;
      pumping.add(runId);
      void pump(runId).catch((err: unknown) => {
        if (!channel.closed) request.log.warn({ err, runId, taskId }, "task stream pump failed");
        channel.close();
      });
    }

    for (const run of task.runs) ensurePump(run.id);

    await watchStatuses({
      channel,
      bus,
      subscribe: (listener) =>
        bus.onOwner(ownerId, (change) => {
          if (change.taskId === taskId) listener(change);
        }),
      snapshot: async () => {
        const fresh = await getTask(pool, ownerId, taskId);
        return fresh?.runs.map((run) => ({ runId: run.id, taskId, status: run.status })) ?? [];
      },
      read: (runId) => currentStatus(ownerId, runId),
      send: (change) => {
        if (change.taskId !== taskId) return;
        ensurePump(change.runId);
        channel.send(SSE_EVENTS.status, change);
      },
      fail(err) {
        if (!channel.closed) request.log.warn({ err, taskId }, "task stream status failed");
        channel.close();
      },
    });
  });

  app.get("/v1/stream/runs", async (request, reply) => {
    const { id: ownerId, expiresAt } = authenticatedUser(request);
    const activeRuns = new Set<string>();
    const sentStatuses = new Map<string, RunStatus>();
    let terminalCount = 0;
    const release = acquire(ownerId);
    if (!release) {
      metrics?.rateLimited.inc({ kind: "sse" });
      return sendError(reply.header("Retry-After", 3), "rate_limited", "too many open event streams");
    }
    const channel = openChannel(reply, request, release, "dashboard");
    const expiry = setTimeout(channel.close, Math.max(0, expiresAt - Date.now())).unref();
    channel.onClose(() => clearTimeout(expiry));

    function sendStatus(change: StatusChange): void {
      if (channel.closed || sentStatuses.get(change.runId) === change.status) return;
      sentStatuses.set(change.runId, change.status);
      if (isTerminal(change.status)) {
        activeRuns.delete(change.runId);
        terminalCount++;
      } else {
        activeRuns.add(change.runId);
      }
      channel.send(SSE_EVENTS.status, change);
      // Reconnect at the limit so a terminal status never has to be forgotten mid-stream.
      if (terminalCount === DASHBOARD_TERMINAL_LIMIT) channel.close();
    }

    async function snapshot(): Promise<StatusChange[]> {
      // Include known runs that finished while LISTEN was disconnected.
      const { rows } = await pool.query<StatusChange>(
        `SELECT r.id AS "runId", r.task_id AS "taskId", r.status
             FROM runs r JOIN tasks t ON t.id = r.task_id
            WHERE t.owner_id = $1
              AND (r.status IN ('QUEUED','PROVISIONING','RUNNING','FINALIZING','CANCELLING')
                   OR r.id = ANY($2::uuid[]))`,
        [ownerId, [...activeRuns]],
      );
      return rows;
    }

    await watchStatuses({
      channel,
      bus,
      subscribe: (listener) => bus.onOwner(ownerId, listener),
      snapshot,
      resync: () => channel.send(SSE_EVENTS.dashboardResync, {}),
      read: (runId) => currentStatus(ownerId, runId),
      send: sendStatus,
      fail(err) {
        if (channel.closed) return;
        request.log.warn({ err }, "dashboard stream status read failed");
        channel.close();
      },
    });
  });
}

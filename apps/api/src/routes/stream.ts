import { isTerminal, type RunEvent, SSE_EVENTS, type StatusChange } from "@ca/contracts";
import type { Pool } from "@ca/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticatedUser } from "../auth.ts";
import { sendError } from "../errors.ts";
import { openSse, type SseChannel } from "../live/sse.ts";
import type { StatusBus } from "../live/status-bus.ts";
import type { RunTailer } from "../live/tailer.ts";
import { eventsPage, getOwnedRun } from "../queries.ts";

const RunParams = z.object({ id: z.uuid() });
const StreamQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0) });

type StreamDeps = { pool: Pool; tailer: RunTailer; bus: StatusBus };

export function registerStreamRoutes(app: FastifyInstance, { pool, tailer, bus }: StreamDeps): void {
  const channels = new Set<SseChannel>();
  let closing = false;
  // Fastify waits for active responses before running onClose.
  app.addHook("preClose", async () => {
    closing = true;
    for (const channel of channels) channel.close();
  });

  function openChannel(reply: FastifyReply, request: FastifyRequest): SseChannel {
    const channel = openSse(reply, request);
    if (closing) channel.close();
    channels.add(channel);
    channel.onClose(() => channels.delete(channel));
    return channel;
  }

  app.get("/v1/runs/:id/stream", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const { id } = RunParams.parse(request.params);
    const run = await getOwnedRun(pool, ownerId, id);
    if (!run) return sendError(reply, "not_found", "run not found");

    const lastEventId = Number(request.headers["last-event-id"]);
    let last =
      Number.isSafeInteger(lastEventId) && lastEventId >= 0
        ? lastEventId
        : StreamQuery.parse(request.query).after;

    let pendingStatus: StatusChange[] | null = [];
    const unsubscribe = bus.onRun(run.id, (change) => {
      if (pendingStatus) pendingStatus.push(change);
      else sendStatus(change);
    });
    const sub = tailer.watch(run.id, last, () => channel.abort());
    const channel = openChannel(reply, request);
    let latestStatus = run.status;
    let replaying = true;
    let idleTimer: NodeJS.Timeout | undefined;

    function scheduleEnd(): void {
      clearTimeout(idleTimer);
      if (replaying || channel.closed || !isTerminal(latestStatus)) return;
      idleTimer = setTimeout(() => {
        channel.send(SSE_EVENTS.end, {});
        channel.close();
      }, 1500).unref();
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
      if (changed) scheduleEnd();
    }

    async function publishStatus(queued: StatusChange[]): Promise<void> {
      pendingStatus = queued;
      const current = await getOwnedRun(pool, ownerId, id);
      if (channel.closed || pendingStatus !== queued) return;
      if (!current) {
        channel.close();
        return;
      }
      sendStatus({ runId: current.id, taskId: current.taskId, status: current.status });
      for (const change of queued) sendStatus(change);
      pendingStatus = null;
    }

    function fail(err: unknown): void {
      if (channel.closed) return;
      request.log.warn({ err, runId: id }, "run stream failed");
      channel.close();
    }

    const unsubscribeReconnect = bus.onReconnect(() => {
      void publishStatus([]).catch(fail);
    });
    channel.onClose(() => {
      sub.close();
      unsubscribe();
      unsubscribeReconnect();
      clearTimeout(idleTimer);
    });
    if (channel.closed) return;

    try {
      await publishStatus(pendingStatus);
      const history: RunEvent[] = [];
      let after: number | null = last;
      while (after !== null && !channel.closed) {
        const page = await eventsPage(pool, ownerId, id, after, 500);
        if (!page) {
          channel.close();
          return;
        }
        history.push(...page.items);
        after = page.nextAfter;
      }
      if (channel.closed) return;

      // Take the Redis snapshot after history. The live stream is ordered, unique and trimmed only from
      // the front, so replay its retained window and use Postgres for older events. If the persistor lags
      // beyond that window, trimmed durable events are unavailable until persistence catches up.
      const backlog = await sub.backlog();
      const windowStart = backlog[0]?.seq;
      for (const event of history) {
        if (channel.closed || (windowStart !== undefined && event.seq >= windowStart)) break;
        sendEvent(event);
        const drained = channel.waitForDrain();
        if (drained) await drained;
      }
      if (channel.closed) return;
      await sub.flush(sendEvent, channel.waitForDrain);
      replaying = false;
      scheduleEnd();
    } catch (err) {
      fail(err);
    }
  });

  app.get("/v1/stream/runs", async (request, reply) => {
    const { id: ownerId } = authenticatedUser(request);
    const activeRuns = new Set<string>();
    let pending: StatusChange[] | null = [];
    const unsubscribe = bus.onOwner(ownerId, (change) => {
      if (pending) pending.push(change);
      else sendStatus(change);
    });
    const channel = openChannel(reply, request);

    function sendStatus(change: StatusChange): void {
      if (isTerminal(change.status)) activeRuns.delete(change.runId);
      else activeRuns.add(change.runId);
      channel.send(SSE_EVENTS.status, change);
    }

    async function publishSnapshot(queued: StatusChange[]): Promise<void> {
      pending = queued;
      try {
        const { rows } = await pool.query<StatusChange>(
          `SELECT r.id AS "runId", r.task_id AS "taskId", r.status
             FROM runs r JOIN tasks t ON t.id = r.task_id
            WHERE t.owner_id = $1
              AND (r.status IN ('QUEUED','PROVISIONING','RUNNING','FINALIZING','CANCELLING')
                   OR r.id = ANY($2::uuid[]))`,
          [ownerId, [...activeRuns]],
        );
        if (channel.closed || pending !== queued) return;
        // Include known runs that finished while LISTEN was disconnected.
        for (const change of rows) sendStatus(change);
        for (const change of queued) sendStatus(change);
        pending = null;
      } catch (err) {
        if (channel.closed || pending !== queued) return;
        request.log.warn({ err }, "dashboard stream snapshot failed");
        channel.close();
      }
    }

    const unsubscribeReconnect = bus.onReconnect(() => void publishSnapshot([]));
    channel.onClose(() => {
      unsubscribe();
      unsubscribeReconnect();
    });
    if (channel.closed) return;
    await publishSnapshot(pending);
  });
}

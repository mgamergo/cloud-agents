import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  CloseCode,
  type DoneMsg,
  type GatewayToSandbox,
  type RunSpec,
  type RunStatus,
  SandboxToGateway,
} from "@ca/contracts";
import { afterEach, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { Emitter } from "./emitter.ts";
import { backoffDelay, GatewayLink, type GatewayLinkOptions } from "./gateway-link.ts";

const runId = crypto.randomUUID();
const spec: RunSpec = {
  runId,
  taskId: crypto.randomUUID(),
  attempt: 1,
  repo: "acme/widgets",
  baseBranch: "main",
  prompt: "p",
  maxTurns: 5,
  deadlineAt: new Date(Date.now() + 60_000).toISOString(),
};
const handlers = { onAck() {}, onResume() {} };
const done: DoneMsg = {
  type: "done",
  summary: "complete",
  changedFiles: [],
  baseSha: "abc",
  diffKey: null,
  transcriptKey: "runs/x/transcript.jsonl",
  lastSeq: 0,
};

type TestLinkOptions = Pick<GatewayLinkOptions, "welcomeTimeoutMs" | "maxBackoffMs">;

let wsServer: WebSocketServer | undefined;
let httpServer: Server | undefined;
let link: GatewayLink | undefined;

afterEach(async () => {
  link?.close();
  link = undefined;
  if (wsServer) {
    const server = wsServer;
    wsServer = undefined;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (httpServer) {
    const server = httpServer;
    httpServer = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function linkTo(server: WebSocketServer | Server, options?: TestLinkOptions): GatewayLink {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP server address");
  link = new GatewayLink({
    url: `ws://127.0.0.1:${address.port}`,
    runId,
    token: "test",
    adapterVersion: "test",
    initialBackoffMs: 10,
    maxBackoffMs: 50,
    ...options,
  });
  return link;
}

async function startGateway(
  receive: (socket: WebSocket, msg: SandboxToGateway, connection: number) => void,
  options?: TestLinkOptions,
) {
  const server = new WebSocketServer({ port: 0 });
  wsServer = server;
  let connections = 0;
  server.on("connection", (socket) => {
    const connection = ++connections;
    socket.on("message", (data) =>
      receive(socket, SandboxToGateway.parse(JSON.parse(data.toString())), connection),
    );
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return { client: linkTo(server, options), connections: () => connections };
}

function send(socket: WebSocket, msg: GatewayToSandbox): void {
  socket.send(JSON.stringify(msg));
}

async function startGatewayWithFinishRejection(status: RunStatus) {
  return startGateway((socket, msg, connection) => {
    if (msg.type === "hello") {
      if (connection === 1) {
        send(socket, { type: "welcome", spec, ackedUpTo: 0 });
      } else {
        const reason = `run is ${status}`;
        send(socket, { type: "reject", reason, status });
        socket.close(CloseCode.Rejected, reason);
      }
    }
    if (msg.type === "done") socket.terminate();
  });
}

it("caps exponential backoff and applies full jitter", () => {
  expect([0, 1, 2, 3, 10].map((attempt) => backoffDelay(attempt, 500, 15_000, () => 1))).toEqual([
    500, 1000, 2000, 4000, 15_000,
  ]);
  expect(backoffDelay(3, 500, 15_000, () => 0)).toBe(0);
});

it("reconnects when the gateway never sends welcome", async () => {
  const { client, connections } = await startGateway(() => {}, { welcomeTimeoutMs: 100, maxBackoffMs: 20 });
  void client.start(handlers);
  await expect.poll(connections, { timeout: 1000 }).toBeGreaterThanOrEqual(2);
});

it("resends unacked events after a reconnect, before any new event", async () => {
  const first: number[] = [];
  const replayed: number[] = [];
  const { client } = await startGateway((socket, msg, connection) => {
    if (msg.type === "hello") send(socket, { type: "welcome", spec, ackedUpTo: connection === 1 ? 0 : 1 });
    if (msg.type !== "event") return;
    const { seq } = msg.event;
    if (connection === 1) {
      first.push(seq);
      if (seq === 1) send(socket, { type: "ack", upTo: 1 });
      if (seq === 3) socket.terminate();
    } else {
      replayed.push(seq);
    }
  });
  const emitter = new Emitter({ runId, send: (m) => client.send(m) });
  const emit = (n: number) =>
    emitter.emit({ type: "log", ephemeral: false, payload: { level: "info", message: `event ${n}` } });
  let resumes = 0;
  await client.start({
    onAck: (n) => emitter.ack(n),
    onResume: (n) => {
      emitter.resume(n);
      resumes++;
    },
  });
  for (const n of [1, 2, 3]) emit(n);
  await expect.poll(() => resumes).toBe(2);
  emit(4);
  await expect.poll(() => replayed).toEqual([2, 3, 4]);
  expect(first).toEqual([1, 2, 3]);
});

it("rejection is terminal", async () => {
  const { client, connections } = await startGateway((socket, msg) => {
    if (msg.type !== "hello") return;
    send(socket, { type: "reject", reason: "run is FAILED" });
    socket.close(CloseCode.Rejected, "run is FAILED");
  });
  await expect(client.start(handlers)).rejects.toThrow("run is FAILED");
  expect(client.cancelled.aborted).toBe(true);
  await delay(300);
  expect(connections()).toBe(1);
});

it("finish is resent after a reconnect until acked", async () => {
  const received: DoneMsg[] = [];
  const { client, connections } = await startGateway((socket, msg, connection) => {
    if (msg.type === "hello") send(socket, { type: "welcome", spec, ackedUpTo: 0 });
    if (msg.type !== "done") return;
    received.push(msg);
    if (connection === 1) {
      socket.terminate();
    } else {
      send(socket, { type: "done.ack" });
      socket.close(1000);
    }
  });
  await client.start(handlers);
  await expect(client.finish(done)).resolves.toBeUndefined();
  expect(received).toEqual([done, done]);
  await delay(300);
  expect(connections()).toBe(2);
});

it("resolves pending done when reconnect is rejected with SUCCEEDED", async () => {
  const { client } = await startGatewayWithFinishRejection("SUCCEEDED");
  await client.start(handlers);
  await expect(client.finish(done)).resolves.toBeUndefined();
  expect(client.cancelled.aborted).toBe(false);
});

it("rejects pending done and aborts when reconnect is rejected with CANCELLED", async () => {
  const { client } = await startGatewayWithFinishRejection("CANCELLED");
  await client.start(handlers);
  const reason = "the gateway rejected the run (status CANCELLED) before acknowledging done";
  await expect(client.finish(done)).rejects.toThrow(reason);
  expect(client.cancelled.aborted).toBe(true);
  expect(client.cancelled.reason).toBe(reason);
});

it("cancel control aborts the signal", async () => {
  const { client } = await startGateway((socket, msg) => {
    if (msg.type !== "hello") return;
    send(socket, { type: "welcome", spec, ackedUpTo: 0 });
    send(socket, { type: "control", action: "cancel" });
  });
  await client.start(handlers);
  await expect.poll(() => client.cancelled.aborted).toBe(true);
  expect(client.cancelled.reason).toBe("cancelled by the platform");
});

it("shutdown aborts the signal", async () => {
  const { client } = await startGateway((socket, msg) => {
    if (msg.type === "hello") send(socket, { type: "welcome", spec, ackedUpTo: 0 });
  });
  await client.start(handlers);
  client.shutdown("received SIGTERM");
  expect(client.cancelled.aborted).toBe(true);
  expect(client.cancelled.reason).toBe("received SIGTERM");
});

it("upload retries 5xx and returns the key", async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    switch (++hits) {
      case 1:
        res.writeHead(503).end("unavailable");
        break;
      case 2:
        res.writeHead(200).end(JSON.stringify({ key: "runs/x/diff.patch" }));
        break;
      default:
        res.writeHead(403).end("forbidden");
    }
  });
  httpServer = server;
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const client = linkTo(server);
  await expect(client.upload("diff", "x")).resolves.toBe("runs/x/diff.patch");
  expect(hits).toBe(2);
  await expect(client.upload("diff", "x")).rejects.toThrow("403): forbidden");
  expect(hits).toBe(3);
});

import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicModelCall, executeRun, GatewayLink } from "@ca/adapter";
import { transition } from "@ca/db";
import { seedRun, startTestDb } from "@ca/db/testing";
import { createGateway, type Gateway } from "@ca/gateway";
import { type MockRequest, readJson, serveMock } from "@ca/mock-model";
import { Persistor } from "@ca/persistor";
import { createLogger, MemoryBlobStore, signRunToken } from "@ca/server-kit";
import { startTestRedis } from "@ca/server-kit/testing";

const SECRET = "s".repeat(32);
const FIXTURE = path.resolve(import.meta.dirname, "../../../fixtures/sample-repo");
const exec = promisify(execFile);

async function prepareFixture(root: string): Promise<string> {
  const work = await mkdtemp(path.join(root, "fixture-"));
  const bareRepo = path.join(root, "sample-repo.git");
  const git = (...args: string[]) =>
    exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], {
      cwd: work,
    });
  await cp(FIXTURE, work, { recursive: true });
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
  await git("clone", "-q", "--bare", work, bareRepo);
  return bareRepo;
}

/** Waits for an asynchronous pipeline observation. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  do {
    if (await predicate()) return;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`pipeline condition did not become true within ${timeoutMs} ms`);
}

/** Starts real gateway and persistor instances backed by throwaway services. */
export async function startPipeline() {
  const root = await mkdtemp(path.join(tmpdir(), "ca-e2e-"));
  const cleanups: (() => Promise<void>)[] = [() => rm(root, { recursive: true, force: true })];

  async function stop(): Promise<void> {
    const errors: unknown[] = [];
    while (cleanups.length > 0) {
      try {
        await cleanups.pop()?.();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length) throw new AggregateError(errors, "pipeline cleanup failed");
  }

  try {
    const bareRepo = await prepareFixture(root);
    const db = await startTestDb();
    cleanups.push(db.stop);
    const cache = await startTestRedis();
    cleanups.push(cache.stop);
    const { pool } = db;
    const { redis } = cache;
    const blobs = new MemoryBlobStore();
    const log = createLogger("e2e");
    log.level = "silent";

    let modelDelay = 2;
    const model = createServer(async (req, res) => {
      try {
        await serveMock((await readJson(req)) as MockRequest, res, { delayMs: modelDelay });
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      model.once("error", reject);
      model.listen(0, () => {
        model.off("error", reject);
        resolve();
      });
    });
    cleanups.push(
      () => new Promise((resolve, reject) => model.close((err) => (err ? reject(err) : resolve()))),
    );
    const modelAddress = model.address();
    if (!modelAddress || typeof modelAddress === "string") throw new Error("expected a TCP model address");
    const modelUrl = `http://127.0.0.1:${modelAddress.port}`;

    const newGateway = () =>
      createGateway({
        pool,
        databaseUrl: db.url,
        redis,
        blobs,
        log,
        tokenSecret: SECRET,
        progressEveryMs: 100,
      });
    let gateway: Gateway | undefined = await newGateway();
    cleanups.push(async () => gateway?.close());
    const gatewayPort = await gateway.listen(0);

    async function restartGateway(): Promise<void> {
      await gateway?.close();
      gateway = undefined;
      gateway = await newGateway();
      await gateway.listen(gatewayPort);
    }

    let persistor: { abort: AbortController; loop: Promise<void> } | undefined;

    async function startPersistor(): Promise<void> {
      const worker = new Persistor({
        redis,
        pool,
        log,
        consumer: `e2e-${crypto.randomUUID()}`,
        options: { blockMs: 100, claimEveryMs: 500, claimIdleMs: 1000 },
      });
      await worker.init();
      const abort = new AbortController();
      persistor = { abort, loop: worker.run(abort.signal) };
    }

    async function stopPersistor(): Promise<void> {
      if (!persistor) return;
      const { abort, loop } = persistor;
      persistor = undefined;
      abort.abort();
      await loop;
    }

    cleanups.push(stopPersistor);
    await startPersistor();

    async function queuedRun(prompt = "Fix the failing test") {
      const { runId, taskId } = await seedRun(pool, { prompt });
      await transition(pool, { runId, to: "PROVISIONING", set: { workerId: "e2e" } });
      const token = await signRunToken(SECRET, runId, new Date(Date.now() + 600_000));
      return { runId, taskId, token };
    }

    async function runSandbox(runId: string, token: string) {
      const link = new GatewayLink({
        url: `ws://127.0.0.1:${gatewayPort}`,
        runId,
        token,
        adapterVersion: "e2e",
        initialBackoffMs: 50,
        maxBackoffMs: 500,
      });
      try {
        return await executeRun({
          runId,
          link,
          callModel: anthropicModelCall(new Anthropic({ baseURL: modelUrl, apiKey: token, maxRetries: 0 })),
          workspace: await mkdtemp(path.join(root, "workspace-")),
          gitUrl: () => bareRepo,
          toolOutputDir: await mkdtemp(path.join(root, "tool-output-")),
          commandTimeoutMs: 30_000,
        });
      } finally {
        link.close();
      }
    }

    return {
      pool,
      redis,
      blobs,
      stop,
      restartGateway,
      startPersistor,
      stopPersistor,
      queuedRun,
      runSandbox,
      setModelDelay(ms: number) {
        modelDelay = ms;
      },
    };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

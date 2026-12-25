// Run against the disposable Compose stack after stack:up.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import {
  CancelResult,
  CreateTaskResult,
  isTerminal,
  objectKeys,
  RunEvent,
  RunEventPage,
  RunView,
  SSE_EVENTS,
  TaskDetailView,
} from "../packages/contracts/src/index.ts";
import { S3BlobStore, shardOf } from "../packages/server-kit/src/index.ts";

const exec = promisify(execFile);
const docker = async (...args: string[]) => (await exec("docker", args, { timeout: 30_000 })).stdout.trim();
const compose = (...args: string[]) => docker("compose", "-f", "infra/docker-compose.yml", ...args);
const apiUrl = "http://127.0.0.1:8000";
const blobs = new S3BlobStore({
  endpoint: "http://127.0.0.1:8333",
  region: "us-east-1",
  bucket: "cloud-agents",
  accessKeyId: "agents",
  secretAccessKey: "agents-secret",
});
const persistorPauseMs = Number(process.env.PERSISTOR_PAUSE_SECONDS ?? 300) * 1000;
const expectedPulls: { id: string; prUrl: string | null }[] = [];

async function dumpRun(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  try {
    const state = await compose(
      "exec",
      "-T",
      "postgres",
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "agents",
      "-d",
      "agents",
      "-P",
      "pager=off",
      "-c",
      `SELECT id, status, attempt, worker_id, lease_expires_at, last_event_seq, error_code
         FROM runs WHERE id = '${id}';
       SELECT seq, type, created_at, left(payload::text, 2000) AS payload
         FROM run_events WHERE run_id = '${id}' ORDER BY seq DESC LIMIT 8;`,
    );
    console.error(`Run ${id}\n${state}`);
  } catch (err) {
    console.error(`Could not read Postgres state for run ${id}`, err);
  }
  try {
    const sandboxes = await docker("ps", "-aq", "--filter", `label=ca.run_id=${id}`);
    for (const sandbox of sandboxes.split(/\s+/).filter(Boolean)) {
      const { stdout, stderr } = await exec("docker", ["logs", "--tail", "50", sandbox], { timeout: 5000 });
      console.error(`Sandbox ${sandbox}\n${stdout}${stderr}`);
    }
  } catch (err) {
    console.error(`Could not read sandbox logs for run ${id}`, err);
  }
}

async function poll<T>(
  description: string,
  check: () => Promise<T | undefined>,
  { timeout = 120_000, runId }: { timeout?: number; runId?: string } = {},
) {
  const end = Date.now() + timeout;
  try {
    do {
      const value = await check();
      if (value !== undefined) return value;
      await wait(250);
    } while (Date.now() < end);
    throw new Error(`Timed out waiting for ${description}`);
  } catch (err) {
    if (runId) await dumpRun(runId);
    throw err;
  }
}

async function request(path: string, init?: RequestInit) {
  const res = await fetch(apiUrl + path, { signal: AbortSignal.timeout(10_000), ...init });
  if (!res.ok) throw new Error(`${path} returned ${res.status}: ${await res.text()}`);
  return res;
}

async function client(name: string) {
  const login = await request("/v1/auth/dev-login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `Chaos ${name} ${crypto.randomUUID().slice(0, 8)}` }),
  });
  const cookie = login.headers.getSetCookie()[0]?.split(";", 1)[0];
  assert(cookie, "dev login must set a session");
  await login.body?.cancel();
  const get = (path: string) => request(path, { headers: { cookie } });
  return {
    cookie,
    async create(prompt = "Fix the failing test [mock:chaos]", key = crypto.randomUUID()) {
      const res = await request("/v1/tasks", {
        method: "POST",
        headers: { cookie, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ repo: "acme/sample-repo", prompt }),
      });
      return CreateTaskResult.parse(await res.json());
    },
    async run(id: string) {
      return RunView.parse(await (await get(`/v1/runs/${id}`)).json());
    },
    async events(id: string) {
      const events: RunEvent[] = [];
      let after: number | null = 0;
      while (after !== null) {
        const page = RunEventPage.parse(
          await (await get(`/v1/runs/${id}/events?after=${after}&limit=1000`)).json(),
        );
        events.push(...page.items);
        after = page.nextAfter;
      }
      return events;
    },
    async task(id: string) {
      return TaskDetailView.parse(await (await get(`/v1/tasks/${id}`)).json());
    },
    cancel(id: string) {
      return fetch(`${apiUrl}/v1/runs/${id}/cancel`, {
        method: "POST",
        headers: { cookie },
        signal: AbortSignal.timeout(10_000),
      });
    },
  };
}

type Client = Awaited<ReturnType<typeof client>>;

async function readStream(
  user: Client,
  runId: string,
  events: RunEvent[],
  signal = AbortSignal.timeout(120_000),
): Promise<"end" | "disconnected"> {
  const res = await request(`/v1/runs/${runId}/stream`, {
    signal,
    headers: { cookie: user.cookie, "Last-Event-ID": String(events.at(-1)?.seq ?? 0) },
  });
  assert(res.body);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const next = await reader.read().catch(() => null);
      if (!next || next.done) return "disconnected";
      buffer += decoder.decode(next.value, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const values = new Map(
          buffer
            .slice(0, end)
            .split("\n")
            .map((line) => {
              const split = line.indexOf(":");
              return [line.slice(0, split), line.slice(split + 1).trimStart()];
            }),
        );
        buffer = buffer.slice(end + 2);
        if (values.get("event") === SSE_EVENTS.end) return "end";
        const data = values.get("data");
        if (values.get("event") === SSE_EVENTS.runEvent && data !== undefined) {
          const event = RunEvent.parse(JSON.parse(data));
          assert.equal(event.runId, runId);
          assert.equal(Number(values.get("id")), event.seq);
          assert(event.seq > (events.at(-1)?.seq ?? 0), "SSE repeated or reordered an event");
          events.push(event);
        }
        end = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function toolStarted(user: Client, id: string) {
  const events = await poll(
    `the first tool call on ${id}`,
    async () => {
      const events = await user.events(id);
      return events.some(({ type }) => type === "tool.call") ? events : undefined;
    },
    { runId: id },
  );
  assert.equal((await user.run(id)).status, "RUNNING");
  return events;
}

async function terminal(user: Client, id: string) {
  return poll(
    `terminal status for ${id}`,
    async () => {
      const run = await user.run(id);
      return isTerminal(run.status) ? run : undefined;
    },
    { runId: id },
  );
}

async function verifySuccess(user: Client, run: RunView) {
  assert.equal(run.status, "SUCCEEDED", JSON.stringify(run));
  assert.equal(run.resultBranch, `agent/${run.id}`);
  assert(run.prUrl);
  const transcript = await blobs.get(objectKeys.transcript(run.id));
  assert(transcript);
  const expected = transcript
    .trimEnd()
    .split("\n")
    .map((line) => RunEvent.parse(JSON.parse(line)));
  assert(expected.length > 5);
  assert.equal(expected.at(-1)?.type, "done");
  assert.deepEqual(await user.events(run.id), expected);
  expectedPulls.push({ id: run.id, prUrl: run.prUrl });
  return expected;
}

async function killService(service: string, whileDown: () => Promise<void>) {
  await compose("kill", "--signal", "SIGKILL", service);
  try {
    await whileDown();
  } finally {
    await compose("start", service);
  }
}

async function apiReady(runId?: string) {
  await poll(
    "API health",
    async () => {
      const healthy = await fetch("http://127.0.0.1:3001/healthz", {
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      await healthy?.body?.cancel();
      return healthy?.ok || undefined;
    },
    { runId },
  );
}

async function processCrash(service: string) {
  const user = await client(service);
  const key = crypto.randomUUID();
  const { runId, taskId } = await user.create(
    service === "orchestrator" ? "Fix the failing test [mock:chaos-adoption]" : undefined,
    key,
  );
  const events: RunEvent[] = [];
  const stream = service === "api" ? readStream(user, runId, events) : undefined;
  void stream?.catch(() => {});
  if (stream) {
    await poll(
      "live SSE before API crash",
      async () => events.some(({ type }) => type === "tool.call") || undefined,
      { runId },
    );
  } else {
    await toolStarted(user, runId);
  }

  const worker = () =>
    compose(
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "agents",
      "-d",
      "agents",
      "-Atc",
      `SELECT worker_id FROM runs WHERE id = '${runId}' AND status = 'RUNNING'`,
    );
  const primary = service === "orchestrator" ? await worker() : undefined;
  const tokensAtKill = (await user.run(runId)).inputTokens;
  await killService(service, async () => {
    if (service === "api") {
      assert.equal(await stream, "disconnected");
    } else if (service === "github-mock") {
      await poll(
        "FINALIZING while GitHub is down",
        async () => (await user.run(runId)).status === "FINALIZING" || undefined,
        { runId },
      );
      await wait(1500);
    } else if (service === "gateway") {
      // The model call after the tool goes through the proxy and is metered, so rising usage proves the
      // tool completed while the gateway was down and its events must be delivered from the buffer.
      await poll(
        "tool completion while the gateway is down",
        async () => (await user.run(runId)).inputTokens > tokensAtKill || undefined,
        { timeout: 30_000, runId },
      );
    } else {
      await wait(1000);
    }
  });

  if (service === "postgres") {
    await poll(
      "recovered Postgres",
      async () =>
        await compose("exec", "-T", "postgres", "pg_isready", "-U", "agents").catch(() => undefined),
      { runId },
    );
  }
  if (service === "api" || service === "postgres") await apiReady(runId);
  if (service === "api") {
    const replay = await user.create(undefined, key);
    assert.deepEqual(replay, { runId, runIds: [runId], taskId, replay: true });
  }
  if (primary !== undefined) {
    assert(primary, "orchestrator had no owner before SIGKILL");
    await poll(
      "a new lease holder while the sandbox remains running",
      async () => {
        const adopted = await worker();
        return adopted && adopted !== primary ? adopted : undefined;
      },
      { timeout: 38_000, runId },
    );
  }
  const resumed = stream ? readStream(user, runId, events) : undefined;
  void resumed?.catch(() => {});
  const run = await terminal(user, runId);
  const transcript = await verifySuccess(user, run);
  if (resumed) {
    const result = await resumed;
    if (result !== "end") await dumpRun(runId);
    assert.equal(result, "end");
    assert.deepEqual(
      events.filter(({ ephemeral }) => !ephemeral),
      transcript,
    );
  }
  console.log(`PASS SIGKILL ${service} during ${runId}`);
}

async function sandboxCrash() {
  const user = await client("Sandbox");
  const { runId, taskId } = await user.create();
  const before = await toolStarted(user, runId);
  const container = await docker("ps", "-q", "--filter", `label=ca.run_id=${runId}`);
  assert(container, "sandbox missing before SIGKILL");
  await docker("kill", "--signal", "SIGKILL", container);
  const failed = await terminal(user, runId);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.errorCode, "sandbox_lost");
  assert.deepEqual((await user.events(runId)).slice(0, before.length), before);
  const next = await poll(
    "the scheduled retry",
    async () => (await user.task(taskId)).runs.find(({ attempt }) => attempt === 2),
    { runId },
  );
  await verifySuccess(user, await terminal(user, next.id));
  assert.equal((await user.task(taskId)).runs.length, 2);
  expectedPulls.push({ id: runId, prUrl: null });
  console.log(`PASS SIGKILL sandbox ${runId}, recovered in attempt 2`);
}

async function pausePersistor() {
  const user = await client("Persistor pause");
  const { runId } = await user.create("Wait for cancellation [mock:slow]");
  await toolStarted(user, runId);
  const events: RunEvent[] = [];
  const stop = new AbortController();
  const stream = readStream(user, runId, events, stop.signal);
  void stream.catch(() => {});
  try {
    await compose("pause", "persistor");
    try {
      await wait(persistorPauseMs);
      const backlog = await compose("exec", "-T", "redis", "redis-cli", "XLEN", `persist:${shardOf(runId)}`);
      assert(Number(backlog) > 0, "persistor pause did not build a backlog");
      const persisted = (await user.events(runId)).at(-1)?.seq ?? 0;
      assert(
        events.some(({ seq, ephemeral }) => !ephemeral && seq > persisted),
        "live view stopped with the persistor",
      );
      await compose("unpause", "persistor");
      await poll(
        "persistor to catch up",
        async () => (await user.events(runId)).some(({ seq }) => seq > persisted) || undefined,
        { runId },
      );
    } finally {
      // Recover the stack even when an assertion fails while the process is frozen.
      await compose("unpause", "persistor").catch(() => {});
    }
    assert.equal((await user.cancel(runId)).status, 202);
    assert.equal((await terminal(user, runId)).status, "CANCELLED");
    assert.equal(await stream, "end");
    const durable = events.filter(({ ephemeral }) => !ephemeral);
    await poll(
      "persistor to store all observed events",
      async () => (await user.events(runId)).length >= durable.length || undefined,
      { runId },
    );
    assert.deepEqual((await user.events(runId)).slice(0, durable.length), durable);
    expectedPulls.push({ id: runId, prUrl: null });
  } finally {
    stop.abort();
  }
  console.log("PASS persistor pause, live stream and durable catch-up");
}

async function cancellationRaces() {
  let seed = 20261201;
  const jitter = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % 1500;
  };
  const lanes = await Promise.all(Array.from({ length: 8 }, (_, lane) => client(`Cancels ${lane}`)));
  await Promise.all(
    lanes.map(async (user, lane) => {
      for (let i = lane; i < 100; i += lanes.length) {
        const { runId } = await user.create("Inspect the repo [mock:noop]");
        await wait(jitter());
        const result = await user.cancel(runId);
        if (result.status === 202) {
          assert(["CANCELLED", "CANCELLING"].includes(CancelResult.parse(await result.json()).status));
        } else {
          assert.equal(result.status, 409, await result.text());
        }
        const run = await terminal(user, runId);
        assert(["CANCELLED", "SUCCEEDED"].includes(run.status), JSON.stringify(run));
        assert.equal(run.prUrl, null);
        expectedPulls.push({ id: runId, prUrl: null });
      }
    }),
  );
  console.log("PASS cancellation races for 100 runs");
}

async function verifyPullCounts() {
  const code = `
import assert from "node:assert/strict";
import { MOCK_APP_CREDENTIAL } from "./apps/github-mock/src/server.ts";
const origin = "http://127.0.0.1:8090";
const grant = await fetch(origin + "/app/installations/1/access_tokens", {
  method: "POST",
  headers: { authorization: "Bearer " + MOCK_APP_CREDENTIAL, "content-type": "application/json" },
  body: JSON.stringify({ repositories: ["sample-repo"], permissions: { contents: "write", pull_requests: "write" } }),
});
assert.equal(grant.status, 201);
const { token } = await grant.json();
const res = await fetch(origin + "/repos/acme/sample-repo/pulls?state=all", {
  headers: { authorization: "Bearer " + token },
});
assert.equal(res.status, 200);
const all = await res.json();
for (const { id, prUrl } of JSON.parse(process.argv[1])) {
  const pulls = all.filter((pull) => pull.head.ref === "agent/" + id);
  assert.deepEqual(pulls.map((pull) => [pull.html_url, pull.draft]), prUrl ? [[prUrl, true]] : [], id);
}
`;
  await compose(
    "exec",
    "-T",
    "github-mock",
    "node",
    "--input-type=module",
    "-e",
    code,
    JSON.stringify(expectedPulls),
  );
}

async function noSandboxes() {
  const runIds = new Set<string>();
  try {
    await poll(
      "zero managed containers",
      async () => {
        const runs = await docker(
          "ps",
          "-a",
          "--filter",
          "label=ca.managed=true",
          "--format",
          '{{.ID}} {{.Label "ca.run_id"}}',
        );
        runIds.clear();
        for (const line of runs.split("\n")) {
          const [, id] = line.split(" ");
          if (id) runIds.add(id);
        }
        return runs === "" ? true : undefined;
      },
      { timeout: 150_000 },
    );
  } catch (err) {
    await Promise.all([...runIds].map(dumpRun));
    throw err;
  }
}

async function gracefulExit() {
  const services = ["api", "gateway", "persistor", "orchestrator", "proxy", "github-mock"];
  const containers = (await compose("ps", "-q", ...services)).split("\n");
  assert.equal(containers.length, services.length);
  await compose("stop", "--timeout", "29", ...services);
  const codes = await docker("inspect", "--format", "{{.State.ExitCode}}", ...containers);
  assert.deepEqual(
    codes.split("\n"),
    services.map(() => "0"),
  );
  await compose("start", ...services);
  await apiReady();
  console.log("PASS clean SIGTERM exits within Compose's stop grace period");
}

const crash = (service: string) => () => processCrash(service);

// CI runs each group on its own stack. With no argument, every group runs in turn on one stack.
const groups: Record<string, (() => Promise<void>)[]> = {
  "data-path": ["gateway", "redis", "api", "persistor", "postgres", "proxy"].map(crash),
  takeover: ["orchestrator", "s3", "github-mock"].map(crash),
  lifecycle: [sandboxCrash, cancellationRaces],
  "persistor-pause": [pausePersistor],
};

const [only] = process.argv.slice(2);
if (only !== undefined && !Object.hasOwn(groups, only)) {
  throw new Error(`Unknown group "${only}". Groups: ${Object.keys(groups).join(", ")}`);
}
for (const [name, scenarios] of Object.entries(groups)) {
  if (only !== undefined && name !== only) continue;
  for (const scenario of scenarios) {
    await scenario();
    await noSandboxes();
  }
}
await verifyPullCounts();
await gracefulExit();
console.log(`PASS chaos ${only ?? "suite"}, transcripts, sandbox cleanup and draft PR uniqueness`);

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { AgentModel } from "@ca/contracts";
import { DEFAULT_DEPLOYMENT_ID } from "@ca/sandbox-provider";
import { envs, loadEnv } from "@ca/server-kit";
import { z } from "zod";

/** Replica identity, sandbox settings, and scheduling limits. */
export type OrchestratorConfig = {
  workerId: string;
  deploymentId: string;
  runTokenSecret: string;
  sandbox: {
    image: string;
    network: string;
    cpu: number;
    memoryMb: number;
    pidsLimit: number;
    runtime: string;
  };
  /** Values passed to the adapter inside a sandbox. */
  sandboxEnv: { gatewayUrl: string; llmBaseUrl: string; gitBaseUrl: string; agentModel: string };
  maxConcurrent: number;
  perOwnerLimit: number;
  leaseSeconds: number;
  deadlineMinutes: number;
  deferSeconds: number;
  claimPollMs: number;
  heartbeatMs: number;
  watchdogMs: number;
  stallMinutes: number;
  provisionMinutes: number;
  selfFenceMs: number;
  reapMs: number;
  orphanGraceMs: number;
  finalizingMinutes: number;
  maxFinalizers: number;
  adminPort: number;
};

function positiveInt(fallback: number) {
  return envs.int(fallback).refine((value) => value > 0, "must be positive");
}

/** Validates the environment and gives this process a fresh worker ID. */
export function configFromEnv(env?: NodeJS.ProcessEnv): OrchestratorConfig {
  const values = loadEnv(
    {
      RUN_TOKEN_SECRET: envs.secret(),
      SANDBOX_IMAGE: z.string().min(1).default("cloud-agents/sandbox:dev"),
      SANDBOX_NETWORK: z.string().min(1).default("cloud-agents_sandboxes"),
      SANDBOX_CPU: z.coerce.number().positive().default(2),
      SANDBOX_MEMORY_MB: positiveInt(4096),
      SANDBOX_PIDS: positiveInt(512),
      SANDBOX_RUNTIME: z
        .string()
        .regex(/^[A-Za-z0-9_.-]+$/)
        .default("runc"),
      SANDBOX_DEPLOYMENT_ID: z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,128}$/)
        .default(DEFAULT_DEPLOYMENT_ID),
      SANDBOX_GATEWAY_URL: envs.url().default("ws://gateway:8080"),
      SANDBOX_LLM_BASE_URL: envs.url().default("http://proxy:8080/llm"),
      SANDBOX_GIT_BASE_URL: envs.url().default("http://proxy:8080/git"),
      AGENT_MODEL: AgentModel,
      MAX_CONCURRENT: positiveInt(4),
      PER_OWNER_LIMIT: positiveInt(3),
      LEASE_SECONDS: positiveInt(30),
      DEADLINE_MINUTES: positiveInt(60),
      DEFER_SECONDS: positiveInt(10),
      CLAIM_POLL_MS: positiveInt(2000),
      HEARTBEAT_MS: positiveInt(10000),
      WATCHDOG_MS: positiveInt(5000),
      STALL_MINUTES: positiveInt(10),
      PROVISION_MINUTES: positiveInt(2),
      SELF_FENCE_MS: positiveInt(20000),
      REAP_MS: positiveInt(30_000),
      ORPHAN_GRACE_MS: positiveInt(120_000),
      FINALIZING_MINUTES: positiveInt(5),
      MAX_FINALIZERS: positiveInt(2),
      ADMIN_PORT: envs.port(9091),
    },
    env,
  );
  // heartbeat < self-fence < lease: a renewal must land before the fence closes, and the fence must close
  // before the lease can expire, so a replica never acts on a lease another replica may already hold.
  const leaseMs = values.LEASE_SECONDS * 1000;
  if (!(values.HEARTBEAT_MS * 2 <= values.SELF_FENCE_MS && values.SELF_FENCE_MS < leaseMs)) {
    throw new Error(
      `invalid timing: need HEARTBEAT_MS * 2 <= SELF_FENCE_MS < LEASE_SECONDS * 1000 (got ${values.HEARTBEAT_MS}, ${values.SELF_FENCE_MS}, ${leaseMs})`,
    );
  }
  return {
    workerId: `${hostname()}-${randomUUID().slice(0, 8)}`,
    deploymentId: values.SANDBOX_DEPLOYMENT_ID,
    runTokenSecret: values.RUN_TOKEN_SECRET,
    sandbox: {
      image: values.SANDBOX_IMAGE,
      network: values.SANDBOX_NETWORK,
      cpu: values.SANDBOX_CPU,
      memoryMb: values.SANDBOX_MEMORY_MB,
      pidsLimit: values.SANDBOX_PIDS,
      runtime: values.SANDBOX_RUNTIME,
    },
    sandboxEnv: {
      gatewayUrl: values.SANDBOX_GATEWAY_URL,
      llmBaseUrl: values.SANDBOX_LLM_BASE_URL,
      gitBaseUrl: values.SANDBOX_GIT_BASE_URL,
      agentModel: values.AGENT_MODEL,
    },
    maxConcurrent: values.MAX_CONCURRENT,
    perOwnerLimit: values.PER_OWNER_LIMIT,
    leaseSeconds: values.LEASE_SECONDS,
    deadlineMinutes: values.DEADLINE_MINUTES,
    deferSeconds: values.DEFER_SECONDS,
    claimPollMs: values.CLAIM_POLL_MS,
    heartbeatMs: values.HEARTBEAT_MS,
    watchdogMs: values.WATCHDOG_MS,
    stallMinutes: values.STALL_MINUTES,
    provisionMinutes: values.PROVISION_MINUTES,
    selfFenceMs: values.SELF_FENCE_MS,
    reapMs: values.REAP_MS,
    orphanGraceMs: values.ORPHAN_GRACE_MS,
    finalizingMinutes: values.FINALIZING_MINUTES,
    maxFinalizers: values.MAX_FINALIZERS,
    adminPort: values.ADMIN_PORT,
  };
}

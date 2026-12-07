export { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createRedis, type Redis } from "./streams.ts";

export type TestRedis = { redis: Redis; url: string; stop: () => Promise<void> };

/** Starts a throwaway Redis in Docker. One per test file. */
export async function startTestRedis(): Promise<TestRedis> {
  const container: StartedRedisContainer = await new RedisContainer("redis:8-alpine").start();
  const url = container.getConnectionUrl();
  const redis = createRedis(url, "test");
  return {
    redis,
    url,
    stop: async () => {
      redis.disconnect();
      await container.stop();
    },
  };
}

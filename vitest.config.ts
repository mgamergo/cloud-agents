import { defineConfig } from "vitest/config";

// Two projects: `unit` needs nothing but Node; `integration` starts real Postgres
// and Redis with Testcontainers, so it needs a Docker daemon.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["{apps,packages,sandbox,tests}/*/src/**/*.test.ts"],
          exclude: ["**/*.int.test.ts", "**/node_modules/**", "apps/web/**"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["{apps,packages,sandbox,tests}/*/src/**/*.int.test.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
          // Containers are shared per file; files run in parallel workers.
          fileParallelism: true,
        },
      },
    ],
  },
});

# 0001. One TypeScript monorepo, bun for packages, Node for runtime

Status: accepted

## Context

The system has seven processes (API, orchestrator, gateway, persistor, proxy, sandbox adapter, web UI) that
share a lot of contracts: the run status machine, the event envelope, the gateway WebSocket protocol, and
the REST payloads. If any two disagree about what an event looks like, the bug only shows up at runtime.

## Decision

- **One language, TypeScript, for every process including the UI.** Contracts are zod schemas in
  `packages/contracts`. A schema gives both a runtime validator (used at every trust boundary) and a static
  type (used everywhere else), so changing an event is a compile error in every consumer.
- **bun workspaces as the package manager.** Fast installs and a single lockfile. Internal packages are
  linked with `workspace:*`.
- **Node 24+ as the runtime, running `.ts` files directly** with Node's built-in type stripping. There is no
  build step for services. The tsconfig enforces `erasableSyntaxOnly`, so the code uses only syntax that can
  be stripped (no enums, no parameter properties, no namespaces).
- **The sandbox adapter is the exception:** it is bundled with esbuild into one file, so the sandbox image
  carries a single script and no `node_modules`.
- **Biome** for lint and format, **Vitest** for tests, **Testcontainers** for integration tests against real
  Postgres and Redis.

## Alternatives considered

- **Go for the orchestrator.** Reads well on a resume and suits a long-running daemon. Rejected because it
  splits the contracts across two languages and the design gains nothing from it at this scale.
- **bun as the runtime too.** Rejected for now: dockerode and Testcontainers are tested against Node, and
  the orchestrator's Docker socket handling is the last place to discover runtime differences.
- **A `tsc` build to `dist/`.** Works, but adds a watch process and stale-output bugs. Type stripping removes
  the step entirely; `tsc --noEmit` still type-checks everything in CI.
- **pnpm.** Equally good. bun was chosen because the project owner prefers it.

## Consequences

- One `bun run check` validates the whole system.
- Erasable-only syntax: string-literal unions and `as const` objects instead of `enum`.
- Containers run `node apps/<name>/src/main.ts` on `node:24-slim`, with `node_modules` installed by bun in a
  build stage.

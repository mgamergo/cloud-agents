#!/usr/bin/env bash
# Runs Vitest inside a Linux container, for tests that need a POSIX shell (the sandbox adapter's bash tool)
# on a non-Linux host. Testcontainers inside reaches the host's Docker through the mounted socket.
#
#   scripts/test-in-linux.sh --project integration tests/e2e
#   scripts/test-in-linux.sh --project unit sandbox/adapter
#
# The repository is mounted read-only and copied (without node_modules) into the container, so the Linux
# install never touches the host's node_modules. bun's package cache is kept in a volume for speed.
set -euo pipefail
cd "$(dirname "$0")/.."
# Git Bash on Windows: `pwd -W` gives a path Docker Desktop understands (C:/...).
repo="$(pwd -W 2>/dev/null || pwd)"
MSYS_NO_PATHCONV=1 docker run --rm --init \
  -v "$repo:/src:ro" \
  -v ca-linux-bun-cache:/root/.bun/install/cache \
  -v /var/run/docker.sock:/var/run/docker.sock \
  --add-host host.docker.internal:host-gateway \
  -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
  -e TESTCONTAINERS_RYUK_DISABLED=true \
  -w /work node:24-bookworm \
  sh -c 'tar -C /src --exclude=node_modules --exclude=.git --exclude=dist -cf - . | tar -xf - \
    && npm i -g bun@1.4.2 >/dev/null 2>&1 && bun install --frozen-lockfile >/dev/null 2>&1 \
    && npx vitest run "$@"' -- "$@"

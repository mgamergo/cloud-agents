# The sandbox image: toolchains plus the adapter, and nothing else. No secrets, no repository code and
# no prompts: those arrive per run. Tag images by date or digest, never `latest`, so every run records
# exactly which toolchain it used.
#
# Build from the repository root:  docker build -f sandbox/image/Dockerfile -t cloud-agents/sandbox:dev .

FROM oven/bun:1.4.2 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile && cd sandbox/adapter && bun run bundle

FROM node:24-bookworm-slim AS node

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ripgrep curl ca-certificates build-essential python3 python3-venv jq less \
 && rm -rf /var/lib/apt/lists/*
# Node and npm, for the adapter and for JavaScript repositories.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
# Ubuntu images ship a uid-1000 "ubuntu" user; replace it with our unprivileged agent user.
RUN userdel -r ubuntu 2>/dev/null || true; useradd -m -u 1000 -s /bin/bash agent \
 && mkdir -p /workspace && chown agent:agent /workspace
COPY --from=build /src/sandbox/adapter/dist/main.mjs /opt/adapter/main.mjs
USER agent
WORKDIR /workspace
ENV GIT_TERMINAL_PROMPT=0 NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false HOME=/home/agent
ENTRYPOINT ["node", "/opt/adapter/main.mjs"]

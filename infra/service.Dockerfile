# One image for every Node service. Node runs the TypeScript sources directly with type stripping.
FROM oven/bun:1.4.2 AS deps
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app /app
ENV NODE_ENV=production
# A fresh named volume copies this directory's ownership so github-mock can seed it as the node user.
RUN mkdir -p /repos && chown node:node /repos
USER node

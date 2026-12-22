# syntax=docker/dockerfile:1
# Three images from one build. None contains a secret, and none takes one at build time.
#   docker build -t soda .                              everything in one container: UI, API, scanner, schedule
#   docker build --target app       -t soda-app .       UI + API + /mcp only          (Azure, deploy/main.bicep)
#   docker build --target collector -t soda-collector . scanner job, also has the CLI (Azure, deploy/main.bicep)

# Tailscale's official programs. Only run if SODA_TAILSCALE_HOSTNAME is set (docs/tailscale.md).
# Raise the version now and then for security fixes: https://tailscale.com/changelog
FROM docker.io/tailscale/tailscale:v1.106.5 AS tailscale

FROM node:22-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json soda.env.example ./
COPY packages packages
COPY apps apps
COPY tools tools
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @soda/web typecheck && pnpm build \
 && cd dist && npm install --omit=dev --no-audit --no-fund \
 && mkdir /data
COPY --from=tailscale /usr/local/bin/tailscaled /usr/local/bin/tailscale /tailscale/
RUN /tailscale/tailscaled --version && /tailscale/tailscale version

# Minimal runtime: no shell, no package manager, runs as non-root (uid 65532).
FROM gcr.io/distroless/nodejs22-debian12:nonroot AS base
WORKDIR /app
COPY --from=build /src/dist/package.json ./
COPY --from=build /src/dist/node_modules ./node_modules
ENV NODE_ENV=production \
    NODE_OPTIONS="--enable-source-maps --no-warnings=ExperimentalWarning" \
    SODA_HOME=/tmp/soda \
    SODA_HOST=0.0.0.0

FROM base AS app
COPY --from=build /src/dist/api.mjs /src/dist/api.mjs.map ./
COPY --from=build /tailscale/ /usr/local/bin/
COPY --from=build /src/dist/public ./public
# Optional custom startup sound: mount an audio file and set SODA_STARTUP_SOUND=/path/to/file.wav
ENV PORT=8080 SODA_STATIC_DIR=/app/public SODA_SNAPSHOT_CACHE_DIR=/tmp/soda-cache SODA_TEMP_DIR=/tmp/soda-work
EXPOSE 8080
CMD ["api.mjs"]

FROM base AS collector
COPY --from=build /src/dist/collector.mjs /src/dist/collector.mjs.map /src/dist/cli.mjs /src/dist/cli.mjs.map ./
ENV SODA_TEMP_DIR=/tmp/soda-work
CMD ["collector.mjs"]

# Last, so it's the default for `docker build .` and for hosts like Railway.
FROM base AS soda
COPY --from=build /src/dist/cli.mjs /src/dist/cli.mjs.map /src/dist/soda.env.example ./
COPY --from=build /tailscale/ /usr/local/bin/
COPY --from=build /src/dist/public ./public
# A new named volume on /data takes over this ownership, so the non-root user can write to it.
COPY --from=build --chown=65532:65532 /data /data
ENV PORT=8080 SODA_HOME=/data SODA_TEMP_DIR=/tmp/soda-work
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["/nodejs/bin/node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["cli.mjs", "start"]

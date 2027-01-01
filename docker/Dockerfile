# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# Must match packageManager in package.json.
# renovate: datasource=npm depName=pnpm versioning=npm
ARG PNPM_VERSION=12.31.0

FROM node:26-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS base

FROM base AS pnpm

# pnpm's install script is what puts its native binary in place. corepack never runs it,
# and npm 12 blocks it unless allowed, so both leave pnpm's shebang-less fallback shim instead.
ARG PNPM_VERSION
RUN npm install -g --allow-scripts=pnpm pnpm@${PNPM_VERSION}

WORKDIR /app

# Build stage
FROM pnpm AS builder

# Copy ALL workspace package.json files for lockfile resolution
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/
COPY packages/shared/package.json ./packages/shared/
COPY packages/emails/package.json ./packages/emails/
COPY packages/translations/package.json ./packages/translations/
COPY packages/test-utils/package.json ./packages/test-utils/

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy source code. data/ only goes into the runner, so it stays out of this layer and its cache.
COPY --exclude=data . .

# Build only production packages (excludes test-utils)
RUN pnpm turbo run build --filter=@tracearr/shared --filter=@tracearr/server --filter=@tracearr/web

# Server runtime deps only: the web app ships as static files, so its packages never load here (ignore-scripts keeps prepare/husky out).
# A stage of its own so pnpm, its store and its caches stay out of the runner.
FROM pnpm AS deps

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json ./apps/server/
COPY packages/shared/package.json ./packages/shared/
COPY packages/emails/package.json ./packages/emails/
COPY docker/layer-times.sh /
# Node never loads the files that are deleted here: source maps, types, TypeScript sources (it refuses
# them inside node_modules) and binaries for other systems. Only node_modules stays, because the
# manifests change more often.
RUN pnpm install --prod --frozen-lockfile --ignore-scripts --filter @tracearr/server... \
    && find . -path '*/node_modules/*' -type f \( -name '*.map' -o -name '*.ts' -o -name '*.cts' -o -name '*.mts' \) -delete \
    && find node_modules -path '*/prebuilds/*' -prune ! -name "linux-$(node -p process.arch)" -exec rm -rf {} + \
    && rm -rf node_modules/.modules.yaml node_modules/.pnpm-workspace-state* node_modules/.pnpm/lock.yaml \
    && find . -name node_modules -prune -o -type f -exec rm {} + \
    && /layer-times.sh .

# Each stage from here on has one layer of the image in /layer, with the same digest in every build
# that has the same files. --link keeps that digest when a layer below it is another one.
FROM base AS layer

COPY docker/layer-times.sh /
WORKDIR /layer

FROM layer AS node-binary

RUN apk add --no-cache binutils \
    && mkdir -p usr/local/bin \
    && strip --strip-unneeded -o usr/local/bin/node /usr/local/bin/node \
    && /layer-times.sh .

# Tailscale VPN binary (userspace networking, no root required). Alpine's package
# trails upstream, so this takes Tailscale's static build at the same pin as
# Dockerfile.supervised.
FROM layer AS tailscale

# renovate: datasource=deb depName=tailscale
ARG TAILSCALE_VERSION=1.106.6
ARG TARGETARCH
RUN apk add --no-cache binutils \
    && wget -qO /tmp/tailscale.tgz "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}.tgz" \
    && tar -xzf /tmp/tailscale.tgz -C /tmp --strip-components=1 \
    && mkdir -p usr/bin usr/sbin \
    && strip --strip-unneeded -o usr/bin/tailscale /tmp/tailscale \
    && strip --strip-unneeded -o usr/sbin/tailscaled /tmp/tailscaled \
    && /layer-times.sh .

FROM layer AS basemap

COPY data/basemap.pmtiles data/BASEMAP_NOTICE.txt app/data/
RUN /layer-times.sh .

# GeoIP databases, refreshed from MaxMind on every build
FROM layer AS geoip-city

COPY data/GeoLite2-City.mmdb app/data/
RUN /layer-times.sh .

FROM layer AS geoip-asn

COPY data/GeoLite2-ASN.mmdb app/data/
RUN /layer-times.sh .

# Fonts and icons of the map, apart from the rest of the web app because they hardly ever change
FROM layer AS map-fonts

COPY --from=builder /app/apps/web/dist/basemaps app/apps/web/dist/basemaps
RUN /layer-times.sh .

# Web static files (served by server or reverse proxy)
FROM layer AS web

COPY --from=builder --exclude=basemaps /app/apps/web/dist app/apps/web/dist
RUN /layer-times.sh .

# The server with the workspace packages and the database migrations
FROM layer AS server

COPY package.json app/
COPY apps/server/package.json app/apps/server/
COPY packages/shared/package.json app/packages/shared/
COPY packages/emails/package.json app/packages/emails/
COPY --from=builder --exclude=**/*.map --exclude=**/*.d.ts /app/apps/server/dist app/apps/server/dist
COPY --from=builder /app/apps/server/scripts app/apps/server/scripts
COPY --from=builder /app/apps/server/src/db/migrations app/apps/server/src/db/migrations
COPY --from=builder --exclude=**/*.map --exclude=**/*.d.ts /app/packages/shared/dist app/packages/shared/dist
COPY --from=builder --exclude=**/*.map --exclude=**/*.d.ts /app/packages/emails/dist app/packages/emails/dist
COPY assets/logo.png app/assets/
RUN /layer-times.sh .

# Alpine with what runs beside Node. Nothing runs npm at runtime, and Node comes in a layer of its own.
FROM base AS system

RUN apk upgrade --no-cache && apk add --no-cache postgresql-client \
    && rm -rf /usr/local/bin/* /usr/local/include /usr/local/lib/node_modules /usr/local/share/doc /usr/local/share/man

# Create non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 tracearr

# Production stage. It starts empty, so that the layers can go from the one that changes least to the
# one that changes most: Docker's older storage downloads every layer above a changed one again, also
# those with the same digest. Only its containerd storage goes by the digest alone.
FROM scratch AS runner

# The ids are those of tracearr and nodejs: --link knows no names
COPY --link --chown=1001:1001 --from=basemap /layer /
COPY --link --chown=1001:1001 --from=map-fonts /layer /
COPY --link --from=node-binary /layer /
COPY --link --from=system / /
COPY --link --from=tailscale /layer /
COPY --link --chown=1001:1001 --from=deps /app /app
COPY --link --chown=1001:1001 --from=geoip-asn /layer /
COPY --link --chown=1001:1001 --from=geoip-city /layer /
COPY --link --chown=1001:1001 --from=web /layer /
COPY --link --chown=1001:1001 --from=server /layer /

ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /app

# Helm pins this to its own PVC mountPath; plain Docker installs mount a named
# volume here. Must stay a path the image creates and chowns, since the server
# mkdirs it at startup and cannot recover from EACCES.
ENV IMAGE_CACHE_DIR=/data/tracearr/image-cache
ENV NODE_ENV=production

# Create image cache and backup directories
RUN mkdir -p /app/data/image-cache /data/tracearr/image-cache /data/backup && \
    chown tracearr:nodejs /app /app/data/image-cache /data/tracearr /data/tracearr/image-cache /data/backup

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER tracearr

# Version info comes last: APP_COMMIT changes every build, and every instruction after it misses the cache
ARG APP_VERSION=0.0.0
ARG APP_TAG=
ARG APP_COMMIT=
ARG APP_BUILD_DATE=
ARG CACHE_BUST

# Write build info to JSON file - can't be overridden by compose ENV vars
RUN echo "Build: ${APP_VERSION} (${APP_COMMIT}) - ${CACHE_BUST:-nocache}" && \
    printf '{"version":"%s","tag":"%s","commit":"%s","buildDate":"%s"}\n' \
      "${APP_VERSION}" "${APP_TAG}" "${APP_COMMIT}" "${APP_BUILD_DATE}" > /app/.build-info.json

ENV APP_VERSION=${APP_VERSION}
ENV APP_TAG=${APP_TAG}
ENV APP_COMMIT=${APP_COMMIT}
ENV APP_BUILD_DATE=${APP_BUILD_DATE}

EXPOSE 3000

# Health check - use 127.0.0.1 to force IPv4 (Alpine wget defaults to IPv6 first)
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/health || exit 1

# OCI image labels for container registries and tools like Renovate
LABEL org.opencontainers.image.source="https://github.com/connorgallopo/Tracearr" \
      org.opencontainers.image.url="https://github.com/connorgallopo/Tracearr" \
      org.opencontainers.image.title="Tracearr" \
      org.opencontainers.image.description="Streaming access manager for Plex, Jellyfin, Emby, tofa, and Silo" \
      org.opencontainers.image.vendor="connorgallopo" \
      org.opencontainers.image.licenses="AGPL-3.0" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${APP_COMMIT}" \
      org.opencontainers.image.created="${APP_BUILD_DATE}"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "apps/server/dist/index.js"]

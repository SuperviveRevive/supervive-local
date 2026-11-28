# SUPERVIVE Revive — Local Edition. Backend + host-run match server.
# Contains NO game files: the install is bind-mounted read-only at /game and
# `setup` writes only into the local-data volume.
FROM oven/bun:1-alpine

# tini: correct SIGTERM delivery, so match/run.ts can deregister its match host.
RUN apk add --no-cache tini

WORKDIR /app

# Dependency-free today (no package-lock / node_modules in the repo); kept so a
# future dependency does not silently break layer caching.
COPY package.json ./
RUN bun install --frozen-lockfile 2>/dev/null || true

COPY server/ ./server/
COPY match/ ./match/
COPY tools/ ./tools/
COPY client/ ./client/

# State lives on a volume; never baked into the image.
ENV REVIVE_DATA_DIR=/data
RUN mkdir -p /data && chown -R bun:bun /app /data
VOLUME ["/data"]

USER bun
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["bun", "server/main.ts"]

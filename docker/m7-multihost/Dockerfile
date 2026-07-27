# The mesh, built from this checkout, for the M7 multi-host proof.
#
# One image runs every role (relay, worker, gateway, nostr relay); compose
# decides which by overriding the command. Debian rather than Alpine because
# better-sqlite3 publishes prebuilt binaries for glibc; the toolchain below is
# the fallback for platforms it does not cover.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages ./packages
COPY adapters ./adapters
COPY apps ./apps
COPY tsconfig.base.json ./
RUN npm ci

COPY scripts ./scripts
RUN npm run build

# Node state (identity, sessions) lives here; a fresh container is a fresh node.
RUN mkdir -p /data && chown node:node /data
USER node
ENV MESH_DATA_DIR=/data

CMD ["node", "apps/mesh-node/dist/cli.js", "start", "--help"]

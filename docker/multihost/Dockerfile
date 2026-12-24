# The mesh, built from this checkout, for the multi-host proof.
#
# One image runs every role (relay, worker, gateway, nostr relay); compose
# decides which by overriding the command. Debian rather than Alpine because
# better-sqlite3 publishes prebuilt binaries for glibc; the toolchain below is
# the fallback for platforms it does not cover.
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages ./packages
COPY adapters ./adapters
COPY apps ./apps
COPY tsconfig.base.json ./
# better-sqlite3's published linux-arm64 prebuild requires GLIBC_2.38;
# bookworm ships 2.36. Delete the prebuilds and compile against the image
# libc, or mesh-node aborts before it can listen.
RUN npm ci \
  && rm -rf node_modules/better-sqlite3/prebuilds \
  && npm rebuild better-sqlite3 --build-from-source

COPY scripts ./scripts
# Host tsbuildinfo must not survive into the image: .dockerignore excludes
# **/dist, and an incremental "up to date" with no outputs makes the next
# workspace fail to resolve @mesh/* types (TS2307). Belt-and-suspenders in case
# a future COPY path reintroduces buildinfo.
RUN find . -name '*.tsbuildinfo' -delete \
  && npm run build

# Node state (identity, sessions) lives here; a fresh container is a fresh node.
RUN mkdir -p /data && chown node:node /data
USER node
ENV MESH_DATA_DIR=/data

CMD ["node", "apps/mesh-node/dist/cli.js", "start", "--help"]

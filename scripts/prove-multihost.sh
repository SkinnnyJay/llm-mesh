#!/usr/bin/env bash
# prove-multihost.sh — run the discovery paths across networks that
# cannot see each other (ADR 0010).
#
# Usage:
#   ./scripts/prove-multihost.sh            # build, run all scenarios, tear down
#   ./scripts/prove-multihost.sh --keep     # leave the topology up afterwards
#   ./scripts/prove-multihost.sh --no-build # reuse the existing image
#
# Needs a running Docker daemon. Everything it dials is inside the compose
# project: no public relay, no public bootstrap peer, no hosted registry.
#
# Writes a machine-readable report to tmp/multihost-report.json, which
# tests/e2e/multihost-gate.test.ts asserts against.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/docker/multihost/compose.yml"
REPORT="${MESH_MULTIHOST_REPORT:-$REPO_ROOT/tmp/multihost-report.json}"
GATEWAY_URL="http://127.0.0.1:${MESH_GATEWAY_HOST_PORT:-18787}"
WORKER_URL="http://127.0.0.1:${MESH_WORKER_HOST_PORT:-18790}"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"

# A fresh shared secret per run unless the caller supplies one.
MESH_CHECKPOINT_TOKEN="${MESH_CHECKPOINT_TOKEN:-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))')}"
export MESH_CHECKPOINT_TOKEN
# Compose interpolates the whole file on every command, and the worker's
# `--relay-peer` needs a peer id that does not exist until the relay is up.
# Exporting it empty keeps `build` and `up relay` working; the real value is
# set below, before anything that reads it starts.
export MESH_RELAY_PEER_ID="${MESH_RELAY_PEER_ID:-}"

KEEP=0
BUILD=1
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --no-build) BUILD=0 ;;
    *) printf 'unknown argument: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

log()  { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✓ %s\033[0m\n' "$*"; }
err()  { printf '\033[1;31m  ✗ %s\033[0m\n' "$*" >&2; }
fail() { err "$*"; exit 1; }

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

# shellcheck source=lib/multihost-probes.sh
source "$REPO_ROOT/scripts/lib/multihost-probes.sh"
# shellcheck source=lib/multihost-scenarios.sh
source "$REPO_ROOT/scripts/lib/multihost-scenarios.sh"
# shellcheck source=lib/multihost-relay-limit.sh
source "$REPO_ROOT/scripts/lib/multihost-relay-limit.sh"
# shellcheck source=lib/multihost-report.sh
source "$REPO_ROOT/scripts/lib/multihost-report.sh"

# A dead daemon is the most likely reason this script cannot run, so it gets a
# named failure rather than a stack of confusing compose errors.
require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    fail "docker is not installed. This proof needs Docker; the rest of the suite does not."
  fi
  if ! docker info >/dev/null 2>&1; then
    err "the Docker daemon is not reachable."
    err "start Docker Desktop (or your daemon) and re-run. Nothing else in this repo needs it:"
    err "  npm test  stays green without Docker, skipping the multi-host gate."
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    fail "docker compose v2 is not available (\`docker compose version\` failed)."
  fi
  # A corrupted Docker Desktop store surfaces as I/O errors on image list/build
  # while `docker info` still succeeds. Fail early with a repair hint.
  if ! docker images >/dev/null 2>&1; then
    fail "Docker can talk to the daemon but cannot list images (often a Desktop disk/I/O fault). Restart Docker Desktop or reset its data, then retry. Host tests do not need Docker."
  fi
}
require_docker

if [ ! -f "$CLIENT_CLI" ] || [ ! -f "$NODE_CLI" ]; then
  log "Building the host CLIs (the client runs outside the topology)…"
  (cd "$REPO_ROOT" && npm run build >/dev/null)
fi

mkdir -p "$(dirname "$REPORT")"

cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    log "Leaving the topology up (--keep). Tear down with:"
    printf '  docker compose -f %s down -v\n' "$COMPOSE_FILE"
    return
  fi
  log "Tearing down…"
  compose down --remove-orphans --volumes >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

if [ "$BUILD" -eq 1 ]; then
  log "Building the mesh image…"
  compose build >/dev/null
  ok "image built"
fi

start_relay
start_worker
scenario_isolation
scenario_relay
scenario_dht
scenario_nostr
scenario_no_bootstrap
start_tight_relay
scenario_over_limit
write_report
print_summary

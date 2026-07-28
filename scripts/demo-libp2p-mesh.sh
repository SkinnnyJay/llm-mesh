#!/usr/bin/env bash
# demo-libp2p-mesh.sh — the libp2p data plane, end to end (M7)
#
# Usage: ./scripts/demo-libp2p-mesh.sh
#
# Phase 1 runs a worker with no HTTP listener at all: the gateway reaches it
# only over a tcp+noise multiaddr, and the peer allowlist names that worker's
# peer id, so nobody else can dial the gateway's libp2p side either.
# Phase 2 kills a libp2p worker mid-session and shows the gateway carrying its
# signed checkpoint onto the surviving worker over libp2p.
#
# The client always speaks plain HTTP to the gateway — that is the point: the
# mesh side is libp2p, the operator side is unchanged.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"
LOG_DIR="${MESH_LOG_DIR:-$REPO_ROOT/.logs}"

# High ports avoid collisions with Docker Desktop leftovers on :8787.
GATEWAY_PORT="${MESH_DEMO_GATEWAY_PORT:-18887}"
W2_HTTP_PORT="${MESH_DEMO_W2_PORT:-18892}"
W3_HTTP_PORT="${MESH_DEMO_W3_PORT:-18893}"
GATEWAY_DIR=/tmp/mesh-libp2p-gateway
W1_DIR=/tmp/mesh-libp2p-w1
W2_DIR=/tmp/mesh-libp2p-w2
W3_DIR=/tmp/mesh-libp2p-w3

GATEWAY_PID=""
W1_PID=""
W2_PID=""
W3_PID=""

log() { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
err() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; }

port_busy() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
  else
    return 1
  fi
}

require_free_ports() {
  local port
  for port in "$@"; do
    if port_busy "$port"; then
      err "port $port is already in use — free it or set MESH_DEMO_*_PORT overrides"
      exit 1
    fi
  done
}

cleanup() {
  log "Cleaning up…"
  for pid in "$GATEWAY_PID" "$W1_PID" "$W2_PID" "$W3_PID"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
  done
  ok "All nodes stopped."
}
trap cleanup EXIT INT TERM

# A libp2p node prints `listening /ip4/…/tcp/<port>/p2p/<peerId>` once bound.
wait_for_multiaddr() {
  local logfile="$1" i addr
  for i in $(seq 1 60); do
    addr=$(sed -n 's|^listening \(/ip4/.*\)$|\1|p' "$logfile" 2>/dev/null | head -1)
    if [ -n "$addr" ]; then
      printf '%s' "$addr"
      return 0
    fi
    sleep 0.5
  done
  return 1
}

wait_for_http() {
  local port="$1" label="$2" i
  printf "  waiting for %s on :%s" "$label" "$port"
  for i in $(seq 1 60); do
    if curl -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      printf ' ready\n'
      return 0
    fi
    printf '.'
    sleep 0.5
  done
  printf '\n'
  err "Timed out waiting for $label"
  return 1
}

log "Checking build…"
if [ ! -f "$NODE_CLI" ] || [ ! -f "$CLIENT_CLI" ]; then
  log "Dist not found — building…"
  (cd "$REPO_ROOT" && npm run build)
fi
ok "Build OK"

rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
ok "Markdown logs will be written to $LOG_DIR"

# ---------------------------------------------------------------------------
# === Phase 1: HTTP client → gateway → libp2p-only worker ===
# ---------------------------------------------------------------------------

log "=== Phase 1: gateway reaches a libp2p-only worker ==="
require_free_ports "$GATEWAY_PORT" "$W2_HTTP_PORT" "$W3_HTTP_PORT"

rm -rf "$W1_DIR" "$GATEWAY_DIR"
mkdir -p "$W1_DIR" "$GATEWAY_DIR"

"$NODE_BIN" "$NODE_CLI" start \
  --transport libp2p \
  --data-dir "$W1_DIR" \
  --log-dir "$LOG_DIR" --log-name worker-1 \
  >"$W1_DIR.log" 2>&1 &
W1_PID=$!
W1_ADDR=$(wait_for_multiaddr "$W1_DIR.log") || { err "worker 1 never printed a multiaddr"; exit 1; }
W1_PEER_ID="${W1_ADDR##*/p2p/}"
ok "Worker 1 (no HTTP listener) at $W1_ADDR"

"$NODE_BIN" "$NODE_CLI" start \
  --port "$GATEWAY_PORT" \
  --transport both \
  --data-dir "$GATEWAY_DIR" \
  --peer "$W1_ADDR" \
  --allowed-peer "$W1_PEER_ID" \
  --log-dir "$LOG_DIR" --log-name gateway \
  >"$GATEWAY_DIR.log" 2>&1 &
GATEWAY_PID=$!
wait_for_http "$GATEWAY_PORT" "gateway"
ok "Gateway dials only $W1_PEER_ID over libp2p; every other peer is refused"

log "Chatting through the gateway (worker 1 executes over libp2p)…"
CHAT_ERR="$(mktemp)"
if ! ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$GATEWAY_PORT" \
  --message "hello over libp2p" \
  --session-id "demo-libp2p-1" \
  --log-dir "$LOG_DIR" --log-name client-phase1 \
  2>"$CHAT_ERR"); then
  err "chat failed:"
  cat "$CHAT_ERR" >&2 || true
  rm -f "$CHAT_ERR"
  exit 1
fi
rm -f "$CHAT_ERR"
echo "  Answer: $ANSWER"
ok "Prompt crossed a tcp+noise stream, not HTTP"

kill "$GATEWAY_PID" 2>/dev/null; wait "$GATEWAY_PID" 2>/dev/null || true; GATEWAY_PID=""
kill "$W1_PID" 2>/dev/null; wait "$W1_PID" 2>/dev/null || true; W1_PID=""
ok "Phase 1 nodes stopped"

# ---------------------------------------------------------------------------
# === Phase 2: kill a libp2p worker; the session continues ===
# ---------------------------------------------------------------------------

log "=== Phase 2: kill-node failover across libp2p ==="
log "Workers 2 and 3 also bind HTTP for inspection; the gateway still dials both by multiaddr."

rm -rf "$W2_DIR" "$W3_DIR" "$GATEWAY_DIR"
mkdir -p "$W2_DIR" "$W3_DIR" "$GATEWAY_DIR"

"$NODE_BIN" "$NODE_CLI" start \
  --port "$W2_HTTP_PORT" --transport both \
  --data-dir "$W2_DIR" \
  --log-dir "$LOG_DIR" --log-name worker-2 \
  >"$W2_DIR.log" 2>&1 &
W2_PID=$!
wait_for_http "$W2_HTTP_PORT" "worker-2"
W2_ADDR=$(wait_for_multiaddr "$W2_DIR.log") || { err "worker 2 never printed a multiaddr"; exit 1; }

"$NODE_BIN" "$NODE_CLI" start \
  --port "$W3_HTTP_PORT" --transport both \
  --data-dir "$W3_DIR" \
  --log-dir "$LOG_DIR" --log-name worker-3 \
  >"$W3_DIR.log" 2>&1 &
W3_PID=$!
wait_for_http "$W3_HTTP_PORT" "worker-3"
W3_ADDR=$(wait_for_multiaddr "$W3_DIR.log") || { err "worker 3 never printed a multiaddr"; exit 1; }

ok "Worker 2 at $W2_ADDR"
ok "Worker 3 at $W3_ADDR"

"$NODE_BIN" "$NODE_CLI" start \
  --port "$GATEWAY_PORT" --transport both \
  --data-dir "$GATEWAY_DIR" \
  --peer "$W2_ADDR" --peer "$W3_ADDR" \
  --allowed-peer "${W2_ADDR##*/p2p/}" --allowed-peer "${W3_ADDR##*/p2p/}" \
  --log-dir "$LOG_DIR" --log-name gateway2 --log-level debug \
  >"$GATEWAY_DIR.log" 2>&1 &
GATEWAY_PID=$!
wait_for_http "$GATEWAY_PORT" "gateway"

log "First turn (worker 2 executes and owns the session)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$GATEWAY_PORT" \
  --message "hello from the mesh" \
  --session-id "demo-libp2p-2" \
  --log-dir "$LOG_DIR" --log-name client-phase2 \
  2>/dev/null)
echo "  Answer: $ANSWER"

log ">>> KILLING worker 2 (pid $W2_PID) <<<"
kill "$W2_PID"; wait "$W2_PID" 2>/dev/null || true; W2_PID=""
if curl -sf "http://127.0.0.1:$W2_HTTP_PORT/health" >/dev/null 2>&1; then
  err "worker 2 still responds — something is wrong"
  exit 1
fi
ok "Worker 2 is gone"

log "Second turn through the same gateway (worker 3 takes over)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$GATEWAY_PORT" \
  --message "continued after worker 2 was killed" \
  --session-id "demo-libp2p-2" \
  --log-dir "$LOG_DIR" --log-name client-phase2 \
  2>/dev/null)
echo "  Answer: $ANSWER"

log "Verifying worker 3 holds both turns (checkpoint arrived over libp2p)…"
"$NODE_BIN" "$CLIENT_CLI" checkpoint get \
  --url "http://127.0.0.1:$W3_HTTP_PORT" \
  --session-id "demo-libp2p-2" | python3 -c "
import sys, json
cp = json.load(sys.stdin)
msgs = cp.get('recentMessages', [])
print(f'  recentMessages count: {len(msgs)}')
for m in msgs:
    print(f'    [{m[\"role\"]}] {m[\"text\"][:60]}')
users = [m['text'] for m in msgs if m['role'] == 'user']
assert len(users) == 2, f'expected two user turns on worker 3, got {len(users)}'
"
ok "Session survived the kill; the checkpoint crossed libp2p, not HTTP"

log "=== Demo complete ==="
ok "Phase 1: HTTP client → gateway → libp2p-only worker, allowlisted by peer id"
ok "Phase 2: worker killed mid-session; gateway rehydrated the next worker over libp2p"
printf '\nEvery node here can also take --autonat --dcutr --relay (libp2p only) to run AutoNAT\nreachability probes and DCUtR hole punching. This demo leaves them off: on loopback there\nis no NAT to traverse, so enabling them would prove nothing. See README §NAT traversal.\n'
printf '\nAdd --dht (plus --bootstrap <multiaddr>, or reuse the --peer addresses) to resolve a peer\nid you were never configured with. This demo hands out multiaddrs directly, so routing\nwould have nothing to find. See README §Peer routing.\n'
printf '\nAdd --nostr --nostr-relay <wss://…> to announce a node on relays you supply, and\n--nostr-peers to pick up peers announced there. This demo needs no relay because every\naddress is local and already known. See README §Optional internet discovery.\n'
printf '\nEverything here is loopback, where the direct address always works. To run the same\npaths across networks that cannot reach each other, use ./scripts/prove-m7-multihost.sh\n(needs Docker). See README §Multi-host proof.\n'
printf '\n\033[1;33mStill open (see README §M7): DHT at scale and under adversaries, NAT traversal against a real router, real-relay Nostr behaviour under rate limits and hostility.\033[0m\n'

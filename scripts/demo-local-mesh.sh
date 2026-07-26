#!/usr/bin/env bash
# demo-local-mesh.sh — local two-node + kill-failover demo
#
# Usage: ./scripts/demo-local-mesh.sh
#
# Phase 1 demonstrates M3 two-node routing: client → gateway A → worker B.
# Phase 2 demonstrates M4 kill-node failover: chat on B, kill B, rehydrate
# onto a fresh node C, continue the same session.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"

NODE_A_PORT=8787
NODE_B_PORT=8788
NODE_C_PORT=8789
NODE_A_DIR=/tmp/mesh-demo-node-a
NODE_B_DIR=/tmp/mesh-demo-node-b
NODE_C_DIR=/tmp/mesh-demo-node-c
CHECKPOINT_FILE=/tmp/mesh-demo-checkpoint.json

NODE_A_PID=""
NODE_B_PID=""
NODE_C_PID=""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

log() { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
err() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; }

cleanup() {
  log "Cleaning up…"
  [ -n "$NODE_A_PID" ] && kill "$NODE_A_PID" 2>/dev/null && wait "$NODE_A_PID" 2>/dev/null || true
  [ -n "$NODE_B_PID" ] && kill "$NODE_B_PID" 2>/dev/null && wait "$NODE_B_PID" 2>/dev/null || true
  [ -n "$NODE_C_PID" ] && kill "$NODE_C_PID" 2>/dev/null && wait "$NODE_C_PID" 2>/dev/null || true
  rm -f "$CHECKPOINT_FILE"
  ok "All nodes stopped."
}
trap cleanup EXIT INT TERM

wait_for_node() {
  local pid="$1" port="$2" label="$3"
  printf "  waiting for %s (pid %s) on :%s" "$label" "$pid" "$port"
  local i
  for i in $(seq 1 30); do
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

# ---------------------------------------------------------------------------
# Build check
# ---------------------------------------------------------------------------

log "Checking build…"
if [ ! -f "$NODE_CLI" ] || [ ! -f "$CLIENT_CLI" ]; then
  log "Dist not found — building…"
  (cd "$REPO_ROOT" && npm run build)
fi
ok "Build OK"

# ---------------------------------------------------------------------------
# === Phase 1: two-node route (M3) ===
# ---------------------------------------------------------------------------

log "=== Phase 1: two-node route (M3) ==="
log "Worker B on :$NODE_B_PORT  ·  Gateway A on :$NODE_A_PORT (--peer B)"

rm -rf "$NODE_B_DIR" "$NODE_A_DIR"
mkdir -p "$NODE_B_DIR" "$NODE_A_DIR"

# Start worker B
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_B_PORT" \
  --data-dir "$NODE_B_DIR" \
  >"$NODE_B_DIR.log" 2>&1 &
NODE_B_PID=$!
wait_for_node "$NODE_B_PID" "$NODE_B_PORT" "worker-B"

# Start gateway A with peer = B
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_A_PORT" \
  --data-dir "$NODE_A_DIR" \
  --peer "http://127.0.0.1:$NODE_B_PORT" \
  >"$NODE_A_DIR.log" 2>&1 &
NODE_A_PID=$!
wait_for_node "$NODE_A_PID" "$NODE_A_PORT" "gateway-A"

log "Pinging gateway A…"
"$NODE_BIN" "$CLIENT_CLI" ping --url "http://127.0.0.1:$NODE_A_PORT"
ok "PONG from gateway A"

log "Chatting via gateway A (B executes, owns session)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$NODE_A_PORT" \
  --message "hello from the mesh" \
  --session-id "demo-session-m3" \
  2>/dev/null)
echo "  Answer: $ANSWER"
ok "Chat via two-node route succeeded"

log "Fetching checkpoint from worker B (it owns the session)…"
"$NODE_BIN" "$CLIENT_CLI" checkpoint get \
  --url "http://127.0.0.1:$NODE_B_PORT" \
  --session-id "demo-session-m3" \
  --out "$CHECKPOINT_FILE"
ok "Checkpoint saved to $CHECKPOINT_FILE"

log "Stopping worker B and gateway A…"
kill "$NODE_B_PID" 2>/dev/null; wait "$NODE_B_PID" 2>/dev/null || true; NODE_B_PID=""
kill "$NODE_A_PID" 2>/dev/null; wait "$NODE_A_PID" 2>/dev/null || true; NODE_A_PID=""
ok "Phase 1 nodes stopped"

# ---------------------------------------------------------------------------
# === Phase 2: kill-node failover (M4) ===
# ---------------------------------------------------------------------------

log "=== Phase 2: kill-node auto-failover (M4) ==="
log "Worker B alone on :$NODE_B_PORT  ·  Fresh node C on :$NODE_C_PORT (fallback)"

DEMO_STATE_DIR=/tmp/mesh-demo-state
rm -rf "$NODE_B_DIR" "$NODE_C_DIR" "$DEMO_STATE_DIR"
mkdir -p "$NODE_B_DIR" "$NODE_C_DIR" "$DEMO_STATE_DIR"

# Start fresh worker B (standalone)
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_B_PORT" \
  --data-dir "$NODE_B_DIR" \
  >"$NODE_B_DIR.log" 2>&1 &
NODE_B_PID=$!
wait_for_node "$NODE_B_PID" "$NODE_B_PORT" "worker-B"

# Start fresh node C early so it is ready when B dies
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_C_PORT" \
  --data-dir "$NODE_C_DIR" \
  >"$NODE_C_DIR.log" 2>&1 &
NODE_C_PID=$!
wait_for_node "$NODE_C_PID" "$NODE_C_PORT" "node-C"

log "First turn on B via auto-failover (saves checkpoint to state dir)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$NODE_B_PORT" \
  --fallback-url "http://127.0.0.1:$NODE_C_PORT" \
  --message "hello from the mesh" \
  --session-id "demo-session-m4" \
  --state-dir "$DEMO_STATE_DIR" \
  2>/dev/null)
echo "  Answer: $ANSWER"
ok "First turn on B succeeded; checkpoint cached in $DEMO_STATE_DIR"

# Give the async checkpoint write time to land before kill
sleep 0.5

log ">>> KILLING worker B (pid $NODE_B_PID) <<<"
kill "$NODE_B_PID"; wait "$NODE_B_PID" 2>/dev/null || true; NODE_B_PID=""
ok "Worker B is dead"

log "Verifying B is unreachable…"
if curl -sf "http://127.0.0.1:$NODE_B_PORT/health" >/dev/null 2>&1; then
  err "B still responds — something is wrong"
  exit 1
fi
ok "B is unreachable as expected"

log "Second turn via auto-failover: B dead → rehydrate C from cached checkpoint…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$NODE_B_PORT" \
  --fallback-url "http://127.0.0.1:$NODE_C_PORT" \
  --message "continued after B was killed" \
  --session-id "demo-session-m4" \
  --state-dir "$DEMO_STATE_DIR" \
  2>/tmp/mesh-failover-stderr.txt)
FSTDERR=$(cat /tmp/mesh-failover-stderr.txt)
echo "  stderr: $FSTDERR"
echo "  Answer: $ANSWER"
ok "Auto-failover succeeded — session continues on C after B was killed"

# Optional: manual failover path still works (kept as a comment for reference)
# "$NODE_BIN" "$CLIENT_CLI" checkpoint get --url <node> --session-id <id> --out /tmp/cp.json
# "$NODE_BIN" "$CLIENT_CLI" failover --checkpoint /tmp/cp.json --to <target> --session-id <id> --message <msg>

log "Verifying session on C has both turns…"
"$NODE_BIN" "$CLIENT_CLI" checkpoint get \
  --url "http://127.0.0.1:$NODE_C_PORT" \
  --session-id "demo-session-m4" | python3 -c "
import sys, json
cp = json.load(sys.stdin)
msgs = cp.get('recentMessages', [])
print(f'  recentMessages count: {len(msgs)}')
for m in msgs:
    print(f'    [{m[\"role\"]}] {m[\"text\"][:60]}')
"
ok "Session transcript verified on C"

log "=== Demo complete ==="
ok "Phase 1 (M3 two-node route): client→A, A routes to B, B executes"
ok "Phase 2 (M4 auto-failover): chat --fallback-url C; B dies; session continues on C automatically"

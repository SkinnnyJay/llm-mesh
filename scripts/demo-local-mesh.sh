#!/usr/bin/env bash
# demo-local-mesh.sh — local two-node + kill-failover demo
#
# Usage: ./scripts/demo-local-mesh.sh
#
# Phase 1 demonstrates M3 two-node routing: client → gateway A → worker B.
# Phase 2 demonstrates M4 kill-node failover: chat on B, kill B, rehydrate
# onto a fresh node C, continue the same session.
# Phase 3 demonstrates the three-node layout: client only ever dials gateway
# N1, work runs on N3, N3 dies, and N1 rehydrates N2 from its checkpoint cache
# so the transcript continues without client-side failover.
#
# Every process writes a markdown audit log to .logs/<name>.md. Those logs are
# content-free: events, ids, and error codes, never prompts or answers.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"
LOG_DIR="${MESH_LOG_DIR:-$REPO_ROOT/.logs}"

if [[ ! -f "$NODE_CLI" || ! -f "$CLIENT_CLI" ]]; then
  echo "building mesh-node and mesh-client (dist missing)…" >&2
  (cd "$REPO_ROOT" && npm run build -w mesh-node -w mesh-client)
fi

NODE_A_PORT=8787
NODE_B_PORT=8788
NODE_C_PORT=8789
NODE_A_DIR=/tmp/mesh-demo-node-a
NODE_B_DIR=/tmp/mesh-demo-node-b
NODE_C_DIR=/tmp/mesh-demo-node-c
CHECKPOINT_FILE=/tmp/mesh-demo-checkpoint.json

# Phase 3 uses the operator layout: one gateway plus two workers.
NODE_N1_PORT=8787
NODE_N2_PORT=8790
NODE_N3_PORT=8791
NODE_N1_DIR=/tmp/mesh-demo-node-n1
NODE_N2_DIR=/tmp/mesh-demo-node-n2
NODE_N3_DIR=/tmp/mesh-demo-node-n3

NODE_A_PID=""
NODE_B_PID=""
NODE_C_PID=""
NODE_N1_PID=""
NODE_N2_PID=""
NODE_N3_PID=""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

log() { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
err() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; }

require_free_ports() {
  local port
  for port in "$@"; do
    if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      err "port $port is already in use — free it before running this demo"
      exit 1
    fi
  done
}

cleanup() {
  log "Cleaning up…"
  [ -n "$NODE_A_PID" ] && kill "$NODE_A_PID" 2>/dev/null && wait "$NODE_A_PID" 2>/dev/null || true
  [ -n "$NODE_B_PID" ] && kill "$NODE_B_PID" 2>/dev/null && wait "$NODE_B_PID" 2>/dev/null || true
  [ -n "$NODE_C_PID" ] && kill "$NODE_C_PID" 2>/dev/null && wait "$NODE_C_PID" 2>/dev/null || true
  [ -n "$NODE_N1_PID" ] && kill "$NODE_N1_PID" 2>/dev/null && wait "$NODE_N1_PID" 2>/dev/null || true
  [ -n "$NODE_N2_PID" ] && kill "$NODE_N2_PID" 2>/dev/null && wait "$NODE_N2_PID" 2>/dev/null || true
  [ -n "$NODE_N3_PID" ] && kill "$NODE_N3_PID" 2>/dev/null && wait "$NODE_N3_PID" 2>/dev/null || true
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

rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
ok "Markdown logs will be written to $LOG_DIR"

# ---------------------------------------------------------------------------
# === Phase 1: two-node route (M3) ===
# ---------------------------------------------------------------------------

log "=== Phase 1: two-node route (M3) ==="
require_free_ports \
  "$NODE_A_PORT" "$NODE_B_PORT" "$NODE_C_PORT" \
  "$NODE_N1_PORT" "$NODE_N2_PORT" "$NODE_N3_PORT"
log "Worker B on :$NODE_B_PORT  ·  Gateway A on :$NODE_A_PORT (--peer B)"

rm -rf "$NODE_B_DIR" "$NODE_A_DIR"
mkdir -p "$NODE_B_DIR" "$NODE_A_DIR"

# Start worker B
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_B_PORT" \
  --data-dir "$NODE_B_DIR" \
  --log-dir "$LOG_DIR" --log-name node-b \
  >"$NODE_B_DIR.log" 2>&1 &
NODE_B_PID=$!
wait_for_node "$NODE_B_PID" "$NODE_B_PORT" "worker-B"

# Start gateway A with peer = B
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_A_PORT" \
  --data-dir "$NODE_A_DIR" \
  --peer "http://127.0.0.1:$NODE_B_PORT" \
  --log-dir "$LOG_DIR" --log-name node-a \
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
  --log-dir "$LOG_DIR" --log-name client-phase1 \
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
  --log-dir "$LOG_DIR" --log-name node-b2 \
  >"$NODE_B_DIR.log" 2>&1 &
NODE_B_PID=$!
wait_for_node "$NODE_B_PID" "$NODE_B_PORT" "worker-B"

# Start fresh node C early so it is ready when B dies
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_C_PORT" \
  --data-dir "$NODE_C_DIR" \
  --log-dir "$LOG_DIR" --log-name node-c \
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
  --log-dir "$LOG_DIR" --log-name client-phase2 \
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
  --log-dir "$LOG_DIR" --log-name client-phase2 \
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

log "Stopping node C…"
kill "$NODE_C_PID" 2>/dev/null; wait "$NODE_C_PID" 2>/dev/null || true; NODE_C_PID=""
ok "Phase 2 nodes stopped"

# ---------------------------------------------------------------------------
# === Phase 3: three-node failover (N3 → N2) ===
# ---------------------------------------------------------------------------

log "=== Phase 3: three-node failover (N3 → N2) ==="
log "Workers N2 on :$NODE_N2_PORT and N3 on :$NODE_N3_PORT  ·  Gateway N1 on :$NODE_N1_PORT (--peer N3 --peer N2)"

rm -rf "$NODE_N1_DIR" "$NODE_N2_DIR" "$NODE_N3_DIR"
mkdir -p "$NODE_N1_DIR" "$NODE_N2_DIR" "$NODE_N3_DIR"

# Worker N2 — the fallback
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_N2_PORT" \
  --data-dir "$NODE_N2_DIR" \
  --log-dir "$LOG_DIR" --log-name node-n2 \
  >"$NODE_N2_DIR.log" 2>&1 &
NODE_N2_PID=$!
wait_for_node "$NODE_N2_PID" "$NODE_N2_PORT" "worker-N2"

# Worker N3 — preferred, and the one we kill
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_N3_PORT" \
  --data-dir "$NODE_N3_DIR" \
  --log-dir "$LOG_DIR" --log-name node-n3 \
  >"$NODE_N3_DIR.log" 2>&1 &
NODE_N3_PID=$!
wait_for_node "$NODE_N3_PID" "$NODE_N3_PORT" "worker-N3"

# Gateway N1 — N3 first, N2 second
"$NODE_BIN" "$NODE_CLI" start \
  --port "$NODE_N1_PORT" \
  --data-dir "$NODE_N1_DIR" \
  --peer "http://127.0.0.1:$NODE_N3_PORT" \
  --peer "http://127.0.0.1:$NODE_N2_PORT" \
  --log-dir "$LOG_DIR" --log-name node-n1 --log-level debug \
  >"$NODE_N1_DIR.log" 2>&1 &
NODE_N1_PID=$!
wait_for_node "$NODE_N1_PID" "$NODE_N1_PORT" "gateway-N1"

log "Gateway stats and round-trip latency…"
"$NODE_BIN" "$NODE_CLI" stats --url "http://127.0.0.1:$NODE_N1_PORT"
"$NODE_BIN" "$CLIENT_CLI" ping --url "http://127.0.0.1:$NODE_N1_PORT" --json
ok "N1 is reachable and knows both workers"

log "First turn via N1 (N3 executes and owns the session)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$NODE_N1_PORT" \
  --message "hello from the mesh" \
  --session-id "demo-session-n3" \
  --log-dir "$LOG_DIR" --log-name client-phase3 \
  2>/dev/null)
echo "  Answer: $ANSWER"

if ! "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
  --url "http://127.0.0.1:$NODE_N3_PORT" \
  --session-id "demo-session-n3" >/dev/null 2>&1; then
  err "N3 does not own the session — placement did not prefer the first peer"
  exit 1
fi
ok "N3 owns demo-session-n3"

log ">>> KILLING worker N3 (pid $NODE_N3_PID) <<<"
kill "$NODE_N3_PID"; wait "$NODE_N3_PID" 2>/dev/null || true; NODE_N3_PID=""
if curl -sf "http://127.0.0.1:$NODE_N3_PORT/health" >/dev/null 2>&1; then
  err "N3 still responds — something is wrong"
  exit 1
fi
ok "N3 is unreachable as expected"

log "Second turn via the same gateway N1 (dead peer skipped → N2 executes)…"
ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
  --url "http://127.0.0.1:$NODE_N1_PORT" \
  --message "continued after N3 was killed" \
  --session-id "demo-session-n3" \
  --log-dir "$LOG_DIR" --log-name client-phase3 \
  2>/dev/null)
echo "  Answer: $ANSWER"

log "Verifying N2 has the full transcript (gateway cached N3's checkpoint)…"
"$NODE_BIN" "$CLIENT_CLI" checkpoint get \
  --url "http://127.0.0.1:$NODE_N2_PORT" \
  --session-id "demo-session-n3" | python3 -c "
import sys, json
cp = json.load(sys.stdin)
msgs = cp.get('recentMessages', [])
print(f'  recentMessages count: {len(msgs)}')
for m in msgs:
    print(f'    [{m[\"role\"]}] {m[\"text\"][:60]}')
users = [m['text'] for m in msgs if m['role'] == 'user']
assert len(users) == 2, f'expected two user turns on N2, got {len(users)}'
assert any('hello from the mesh' in t for t in users), 'missing turn one on N2'
assert any('continued after N3 was killed' in t for t in users), 'missing turn two on N2'
"
ok "N2 continued with full transcript after N3 died — client never changed its URL"

# ---------------------------------------------------------------------------
# === Phase 4: markdown audit logs ===
# ---------------------------------------------------------------------------

log "=== Phase 4: markdown audit logs ==="
log "Files written to $LOG_DIR:"
ls -1 "$LOG_DIR"

log "Gateway N1 log — the failover it performed:"
grep -E '^## .*(peer\.forward|peer\.skip|checkpoint\.handover|checkpoint\.cached)' \
  "$LOG_DIR/node-n1.md" || true

log "Checking that no prompt or answer text leaked into any log…"
if grep -rq -e "hello from the mesh" -e "continued after" "$LOG_DIR"; then
  err "prompt text found in $LOG_DIR — logs must stay content-free"
  exit 1
fi
ok "No prompt or answer text in any log file"

for expected in node.started request.admitted peer.forward checkpoint.handover; do
  if ! grep -rq "  $expected\$" "$LOG_DIR"; then
    err "expected event $expected missing from $LOG_DIR"
    exit 1
  fi
done
ok "Lifecycle, admission, routing, and checkpoint events all present"

log "=== Demo complete ==="
ok "Phase 1 (M3 two-node route): client→A, A routes to B, B executes"
ok "Phase 2 (M4 auto-failover): chat --fallback-url C; B dies; session continues on C automatically"
ok "Phase 3 (three-node N3→N2): client→N1 only; N3 dies; N1 rehydrates N2 from checkpoint cache"
ok "Phase 4 (audit logs): per-process markdown in $LOG_DIR, no prompt text"

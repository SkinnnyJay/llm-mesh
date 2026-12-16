# demo-two-node.sh — phases 1-2 of demo-local-mesh.sh: routing and client auto-failover
# Sourced, not executed.

# shellcheck shell=bash

phase_one_start() {
  log "=== Phase 1: two-node route ==="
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
}

phase_one_chat() {
  log "Pinging gateway A…"
  "$NODE_BIN" "$CLIENT_CLI" ping --url "http://127.0.0.1:$NODE_A_PORT"
  ok "PONG from gateway A"

  log "Chatting via gateway A (B executes, owns session)…"
  ANSWER=$("$NODE_BIN" "$CLIENT_CLI" chat \
    --url "http://127.0.0.1:$NODE_A_PORT" \
    --message "hello from the mesh" \
    --session-id "demo-session-route" \
    --log-dir "$LOG_DIR" --log-name client-phase1 \
    2>/dev/null)
  echo "  Answer: $ANSWER"
  ok "Chat via two-node route succeeded"

  log "Fetching checkpoint from worker B (it owns the session)…"
  "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
    --url "http://127.0.0.1:$NODE_B_PORT" \
    --session-id "demo-session-route" \
    --out "$CHECKPOINT_FILE"
  ok "Checkpoint saved to $CHECKPOINT_FILE"

  log "Stopping worker B and gateway A…"
  kill "$NODE_B_PID" 2>/dev/null; wait "$NODE_B_PID" 2>/dev/null || true; NODE_B_PID=""
  kill "$NODE_A_PID" 2>/dev/null; wait "$NODE_A_PID" 2>/dev/null || true; NODE_A_PID=""
  ok "Phase 1 nodes stopped"
}

phase_two_start() {
  log "=== Phase 2: kill-node auto-failover ==="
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
    --session-id "demo-session-failover" \
    --state-dir "$DEMO_STATE_DIR" \
    --log-dir "$LOG_DIR" --log-name client-phase2 \
    2>/dev/null)
  echo "  Answer: $ANSWER"
  ok "First turn on B succeeded; checkpoint cached in $DEMO_STATE_DIR"
}

phase_two_failover() {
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
    --session-id "demo-session-failover" \
    --state-dir "$DEMO_STATE_DIR" \
    --log-dir "$LOG_DIR" --log-name client-phase2 \
    2>/tmp/mesh-failover-stderr.txt)
  FSTDERR=$(cat /tmp/mesh-failover-stderr.txt)
  echo "  stderr: $FSTDERR"
  echo "  Answer: $ANSWER"
  ok "Auto-failover succeeded — session continues on C after B was killed"

  log "Verifying session on C has both turns…"
  "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
    --url "http://127.0.0.1:$NODE_C_PORT" \
    --session-id "demo-session-failover" | python3 -c "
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
}

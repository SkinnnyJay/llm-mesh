# demo-three-node.sh — phases 3-4 of demo-local-mesh.sh: gateway failover and the audit logs
# Sourced, not executed.

# shellcheck shell=bash

phase_three_start() {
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
}

phase_three_first_turn() {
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
}

phase_three_failover() {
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
}

phase_four_audit_logs() {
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
}

# chaos-gateway-scenarios.sh — scenarios C1-C5: clients talking to a gateway
# Sourced, not executed.

# shellcheck shell=bash

scenario_c1() {
  # C1
  SESSION_C123="chaos-c123"
  ANSWER=$(chat_out \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "chaos turn one" \
    --session-id "$SESSION_C123" \
    --log-dir "$LOG_DIR" --log-name client-c1)
  if assert_answer "$ANSWER" "chaos turn one" "C1"; then
    if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
      --url "http://127.0.0.1:$N3_PORT" \
      --session-id "$SESSION_C123" >/dev/null 2>&1; then
      record_pass "C1" "PASS" "-" "-" "N3 owns session; mesh_ready=${t_ready}ms"
    else
      record_fail "C1" "FAIL" "-" "-" "N3 does not own session"
    fi
  else
    record_fail "C1" "FAIL" "-" "-" "bad answer"
  fi
}

scenario_c2() {
  # C2
  sleep_ms "$KILL_DELAY_MS"
  t_kill=$(epoch_ms)
  log ">>> KILLING N3 (pid $N3_PID) <<<"
  kill_pid N3_PID
  wait_until_down "$N3_PORT" "N3"

  t_fail_start=$(epoch_ms)
  ANSWER=$(chat_out \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "chaos turn two after kill" \
    --session-id "$SESSION_C123" \
    --log-dir "$LOG_DIR" --log-name client-c2)
  failover_ms=$(( $(epoch_ms) - t_fail_start ))

  C2_OK=0
  if assert_answer "$ANSWER" "chaos turn two after kill" "C2"; then
    if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
      --url "http://127.0.0.1:$N2_PORT" \
      --session-id "$SESSION_C123" 2>/dev/null | python3 -c "
import sys, json
cp = json.load(sys.stdin)
users = [m['text'] for m in cp.get('recentMessages', []) if m['role'] == 'user']
assert len(users) >= 2, users
assert any('turn one' in t for t in users)
assert any('turn two' in t for t in users)
"; then
      C2_OK=1
    fi
  fi

  if [[ "$C2_OK" -eq 1 ]]; then
    if [[ "$failover_ms" -gt 30000 ]]; then
      record_fail "C2" "FAIL" "$failover_ms" "-" "failover succeeded but too slow (>30s)"
    else
      record_pass "C2" "PASS" "$failover_ms" "-" "N1→N2 handover; kill_at=${t_kill}"
    fi
  else
    record_fail "C2" "FAIL" "$failover_ms" "-" "handover or transcript assert failed"
  fi
}

scenario_c3() {
  # C3
  sleep_ms "$REVIVE_DELAY_MS"
  t_rev_start=$(epoch_ms)
  log ">>> REVIVING N3 (same data-dir) <<<"
  start_node n3 "$N3_PORT" "$N3_DIR" N3_PID
  recover_ms=$(( $(epoch_ms) - t_rev_start ))

  ANSWER=$(chat_out \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "chaos turn three after revive" \
    --session-id "$SESSION_C123" \
    --log-dir "$LOG_DIR" --log-name client-c3)

  # Record which worker holds the latest checkpoint version.
  OWNER_NOTE="unknown"
  if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
    --url "http://127.0.0.1:$N2_PORT" --session-id "$SESSION_C123" >/dev/null 2>&1; then
    OWNER_NOTE="N2 still has session"
  fi
  if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
    --url "http://127.0.0.1:$N3_PORT" --session-id "$SESSION_C123" >/dev/null 2>&1; then
    OWNER_NOTE="${OWNER_NOTE}; N3 also has session data"
  fi

  if assert_answer "$ANSWER" "chaos turn three after revive" "C3"; then
    record_pass "C3" "PASS" "-" "$recover_ms" "N3 revived; $OWNER_NOTE"
  else
    record_fail "C3" "FAIL" "-" "$recover_ms" "chat after revive failed"
  fi
}

scenario_c4() {
  log "=== C4: kill both workers → EXECUTOR_UNAVAILABLE ==="
  sleep_ms "$KILL_DELAY_MS"
  kill_pid N2_PID
  kill_pid N3_PID
  wait_until_down "$N2_PORT" "N2" || true
  wait_until_down "$N3_PORT" "N3" || true

  t_c4=$(epoch_ms)
  chat_try \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "should fail" \
    --session-id "chaos-c4" \
    --log-dir "$LOG_DIR" --log-name client-c4
  c4_ms=$(( $(epoch_ms) - t_c4 ))

  if [[ "$CHAT_RC" -ne 0 ]] && echo "$CHAT_ERR" | grep -qiE 'EXECUTOR_UNAVAILABLE|unavailable'; then
    if [[ "$c4_ms" -gt 15000 ]]; then
      record_fail "C4" "FAIL" "$c4_ms" "-" "got UNAVAILABLE but slow (>15s)"
    else
      record_pass "C4" "PASS" "$c4_ms" "-" "EXECUTOR_UNAVAILABLE"
    fi
  else
    record_fail "C4" "FAIL" "$c4_ms" "-" "rc=$CHAT_RC err=${CHAT_ERR:0:80}"
  fi

  # Revive workers for C5
  start_node n2 "$N2_PORT" "$N2_DIR" N2_PID
  start_node n3 "$N3_PORT" "$N3_DIR" N3_PID
}

scenario_c5() {
  log "=== C5: kill N1 → client fails → revive N1 ==="
  sleep_ms "$KILL_DELAY_MS"
  kill_pid N1_PID
  wait_until_down "$N1_PORT" "N1"

  chat_try \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "gateway down" \
    --session-id "chaos-c5" \
    --log-dir "$LOG_DIR" --log-name client-c5-down
  if [[ "$CHAT_RC" -eq 0 ]]; then
    record_fail "C5" "FAIL" "-" "-" "chat succeeded while N1 dead"
  else
    # Workers should still be healthy
    if curl -sf "http://127.0.0.1:$N2_PORT/health" >/dev/null \
      && curl -sf "http://127.0.0.1:$N3_PORT/health" >/dev/null; then
      t_c5r=$(epoch_ms)
      start_gateway --peer
      recover_ms=$(( $(epoch_ms) - t_c5r ))
      ANSWER=$(chat_out \
        --url "http://127.0.0.1:$N1_PORT" \
        --message "gateway back" \
        --session-id "chaos-c5" \
        --log-dir "$LOG_DIR" --log-name client-c5-up)
      if assert_answer "$ANSWER" "gateway back" "C5"; then
        record_pass "C5" "PASS" "-" "$recover_ms" "N1 revived; workers stayed up"
      else
        record_fail "C5" "FAIL" "-" "$recover_ms" "chat after N1 revive failed"
      fi
    else
      record_fail "C5" "FAIL" "-" "-" "workers died when N1 was killed"
    fi
  fi

  stop_all_nodes
}

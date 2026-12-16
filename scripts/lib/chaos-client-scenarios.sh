# chaos-client-scenarios.sh — scenarios C6-C7: client failover and the private-work refusal
# Sourced, not executed.

# shellcheck shell=bash

scenario_c6() {
  log "=== C6: client --fallback-url after N3 kill ==="
  require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
  wipe_dirs
  start_node n2 "$N2_PORT" "$N2_DIR" N2_PID
  start_node n3 "$N3_PORT" "$N3_DIR" N3_PID
  # No gateway — client dials workers directly.

  SESSION_C6="chaos-c6"
  ANSWER=$(chat_out \
    --url "http://127.0.0.1:$N3_PORT" \
    --fallback-url "http://127.0.0.1:$N2_PORT" \
    --state-dir "$CLIENT_STATE" \
    --message "client failover one" \
    --session-id "$SESSION_C6" \
    --log-dir "$LOG_DIR" --log-name client-c6a)
  if ! assert_answer "$ANSWER" "client failover one" "C6a"; then
    record_fail "C6" "FAIL" "-" "-" "first turn failed"
  else
    # Wait for client checkpoint cache flush
    sleep_ms 500
    sleep_ms "$KILL_DELAY_MS"
    kill_pid N3_PID
    wait_until_down "$N3_PORT" "N3"

    t_c6=$(epoch_ms)
    ANSWER=$(chat_out \
      --url "http://127.0.0.1:$N3_PORT" \
      --fallback-url "http://127.0.0.1:$N2_PORT" \
      --state-dir "$CLIENT_STATE" \
      --message "client failover two" \
      --session-id "$SESSION_C6" \
      --log-dir "$LOG_DIR" --log-name client-c6b)
    failover_ms=$(( $(epoch_ms) - t_c6 ))

    C6_OK=0
    if assert_answer "$ANSWER" "client failover two" "C6b"; then
      if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
        --url "http://127.0.0.1:$N2_PORT" \
        --session-id "$SESSION_C6" 2>/dev/null | python3 -c "
import sys, json
cp = json.load(sys.stdin)
users = [m['text'] for m in cp.get('recentMessages', []) if m['role'] == 'user']
assert len(users) >= 2
assert any('one' in t for t in users)
assert any('two' in t for t in users)
"; then
        C6_OK=1
      fi
    fi
    if [[ "$C6_OK" -eq 1 ]]; then
      record_pass "C6" "PASS" "$failover_ms" "-" "client rehydrated N2"
    else
      record_fail "C6" "FAIL" "$failover_ms" "-" "client failover transcript assert failed"
    fi
  fi

  stop_all_nodes
}

scenario_c7() {
  log "=== C7: private work never falls back to public peer ==="
  require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
  wipe_dirs
  start_node n2 "$N2_PORT" "$N2_DIR" N2_PID
  start_node n3 "$N3_PORT" "$N3_DIR" N3_PID
  start_gateway --public-peer

  SESSION_C7="chaos-c7"
  ANSWER=$(chat_out \
    --url "http://127.0.0.1:$N1_PORT" \
    --message "private turn one" \
    --session-id "$SESSION_C7" \
    --private \
    --log-dir "$LOG_DIR" --log-name client-c7a)
  if ! assert_answer "$ANSWER" "private turn one" "C7a"; then
    record_fail "C7" "FAIL" "-" "-" "private first turn failed"
  else
    sleep_ms "$KILL_DELAY_MS"
    kill_pid N3_PID
    wait_until_down "$N3_PORT" "N3"

    t_c7=$(epoch_ms)
    chat_try \
      --url "http://127.0.0.1:$N1_PORT" \
      --message "private turn two" \
      --session-id "$SESSION_C7" \
      --private \
      --log-dir "$LOG_DIR" --log-name client-c7b
    c7_ms=$(( $(epoch_ms) - t_c7 ))

    if [[ "$CHAT_RC" -ne 0 ]] && echo "$CHAT_ERR" | grep -qi 'POLICY_DENY'; then
      # Public peer must not have the session
      if "$NODE_BIN" "$CLIENT_CLI" checkpoint get \
        --url "http://127.0.0.1:$N2_PORT" \
        --session-id "$SESSION_C7" >/dev/null 2>&1; then
        record_fail "C7" "FAIL" "$c7_ms" "-" "POLICY_DENY but N2 has checkpoint"
      else
        record_pass "C7" "PASS" "$c7_ms" "-" "POLICY_DENY; public peer empty"
      fi
    else
      record_fail "C7" "FAIL" "$c7_ms" "-" "rc=$CHAT_RC err=${CHAT_ERR:0:80}"
    fi
  fi

  stop_all_nodes
}

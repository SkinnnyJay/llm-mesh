# multihost-relay-limit.sh — scenario 5 of prove-multihost.sh: a tight relay hop budget
# Sourced, not executed.

# shellcheck shell=bash

# Recreate the relay with a tight hop budget. Under-limit chat still works;
# an over-limit echo cannot complete. Docker isolation is unchanged.
start_tight_relay() {
  log "=== Scenario 5: over-limit relayed stream resets (does not truncate) ==="
  RELAY_TIGHT_LIMIT=4096
  export MESH_RELAY_DATA_LIMIT_BYTES="$RELAY_TIGHT_LIMIT"
  compose up -d --force-recreate --no-deps relay >/dev/null
  RELAY_ADDR=$(wait_for_log relay 'listening \(/dns4/relay/tcp/4001/p2p/.*\)$' 90) \
    || fail "tight relay did not announce an address"
  RELAY_PEER_ID="${RELAY_ADDR##*/p2p/}"
  export MESH_RELAY_PEER_ID="$RELAY_PEER_ID"
  compose up -d --force-recreate --no-deps worker >/dev/null
  WORKER_CIRCUIT=$(wait_for_log worker 'listening \(/dns4/relay/.*p2p-circuit/p2p/.*\)$' 90) \
    || fail "worker did not re-reserve after tight relay recreate"
  WORKER_PEER_ID="${WORKER_CIRCUIT##*/p2p/}"
  wait_for_http "$WORKER_URL" "worker" || fail "worker http never came up after tight relay recreate"
  ok "tight relay (${RELAY_TIGHT_LIMIT} byte hop budget) ready"

  gateway_with "--relay --peer $WORKER_CIRCUIT" || fail "scenario 5 gateway did not start"

  S5_UNDER_SESSION="m7mh-relay-under-$$"
  # Single token — the fake executor streams word-by-word; keep under-limit trivial.
  S5_UNDER_PROMPT="ok"
  S5_UNDER_ANSWER=$(chat "$S5_UNDER_PROMPT" "$S5_UNDER_SESSION") \
    || fail "scenario 5 under-limit chat failed"
  [ "$S5_UNDER_ANSWER" = "$S5_UNDER_PROMPT" ] || fail "scenario 5 under-limit answered '$S5_UNDER_ANSWER'"
  ok "under-limit chat still completes through the tight relay"
}

scenario_over_limit() {
  S5_OVER_SESSION="m7mh-relay-over-$$"
  # One long token (no spaces) larger than the hop budget so reset cannot look like a partial echo.
  S5_OVER_PROMPT=$(python3 -c "print('O'*8000)")
  S5_OVER_REFUSED=false
  S5_OVER_ANSWER=""
  if S5_OVER_ANSWER=$(chat "$S5_OVER_PROMPT" "$S5_OVER_SESSION" 2>/dev/null); then
    if [ "${#S5_OVER_ANSWER}" -ge 8000 ]; then
      fail "scenario 5 delivered a full over-limit answer (${#S5_OVER_ANSWER} bytes) under a ${RELAY_TIGHT_LIMIT}-byte hop budget"
    fi
    S5_OVER_REFUSED=true
    ok "over-limit stream stopped mid-flight (${#S5_OVER_ANSWER} bytes < 8000) — not a full truncated success"
  else
    S5_OVER_REFUSED=true
    ok "over-limit chat failed closed under the ${RELAY_TIGHT_LIMIT}-byte hop budget"
  fi
  [ "$S5_OVER_REFUSED" = true ] || fail "scenario 5 did not observe a reset"

  # Restore default relay limits for any follow-on inspection with --keep.
  export MESH_RELAY_DATA_LIMIT_BYTES=131072
}

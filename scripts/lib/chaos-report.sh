# chaos-report.sh — answer checks and the report table for chaos-local-mesh.sh
# Sourced, not executed.

# shellcheck shell=bash

assert_answer() {
  local answer="$1" expected="$2" label="$3"
  if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
    if [[ -z "$answer" ]]; then
      err "$label: expected non-empty answer from cli-agent"
      return 1
    fi
  else
    if [[ "$answer" != "$expected" ]]; then
      err "$label: expected '$expected', got '$answer'"
      return 1
    fi
  fi
  return 0
}

# Report rows: id | status | failover_ms | recover_ms | notes
report_init() {
  mkdir -p "$LOG_DIR"
  {
    echo "# Chaos local mesh report"
    echo
    echo "- started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "- executor: $EXECUTOR$([ "$IS_CLI_AGENT" -eq 1 ] && echo " ($CLI_AGENT_NAME)" || true)"
    echo "- kill_delay_ms: $KILL_DELAY_MS"
    echo "- revive_delay_ms: $REVIVE_DELAY_MS"
    echo
    echo "| ID | Status | failover_ms | recover_ms | notes |"
    echo "|----|--------|-------------|------------|-------|"
  } >"$REPORT"
}

report_row() {
  local id="$1" status="$2" failover_ms="${3:--}" recover_ms="${4:--}" notes="${5:-}"
  printf '| %s | %s | %s | %s | %s |\n' "$id" "$status" "$failover_ms" "$recover_ms" "$notes" >>"$REPORT"
  local detail=""
  if [[ "$failover_ms" != "-" ]]; then
    detail+=" (failover ${failover_ms}ms)"
  fi
  if [[ "$recover_ms" != "-" ]]; then
    detail+=" (recover ${recover_ms}ms)"
  fi
  if [[ "$status" == "PASS" ]]; then
    ok "$id PASS${detail} — $notes"
  else
    err "$id FAIL${detail} — $notes"
  fi
}

record_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  report_row "$@"
}

record_pass() {
  report_row "$@"
}

report_summary() {
  {
    echo
    echo "## Summary"
    echo
    echo "- failures: $FAIL_COUNT"
    echo "- finished: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo
    echo "Audit logs in \`$LOG_DIR\` (content-free)."
  } >>"$REPORT"
}

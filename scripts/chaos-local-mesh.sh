#!/usr/bin/env bash
# chaos-local-mesh.sh — operator demo: timed kill / revive on a 3-node mesh
#
# Usage:
#   ./scripts/chaos-local-mesh.sh
#   MESH_CHAOS_EXECUTOR=cli-agent MESH_CLI_AGENT_NAME=claude ./scripts/chaos-local-mesh.sh
#
# Behavioral gates live in tests/e2e/n3-failover-gate.test.ts; timing/revive
# budgets in tests/evals/. This script is for humans. Default executor is fake.
# Report: .logs/chaos/report.md (content-free audit logs).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="${NODE_BIN:-node}"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"
LOG_DIR="${MESH_LOG_DIR:-$REPO_ROOT/.logs/chaos}"
REPORT="$LOG_DIR/report.md"

KILL_DELAY_MS="${MESH_CHAOS_KILL_DELAY_MS:-500}"
REVIVE_DELAY_MS="${MESH_CHAOS_REVIVE_DELAY_MS:-1000}"
EXECUTOR="${MESH_CHAOS_EXECUTOR:-fake}"
CLI_AGENT_NAME="${MESH_CLI_AGENT_NAME:-claude}"

# Distinct from demo-local-mesh.sh ports.
N1_PORT=9877
N2_PORT=9890
N3_PORT=9891
N1_DIR=/tmp/mesh-chaos-n1
N2_DIR=/tmp/mesh-chaos-n2
N3_DIR=/tmp/mesh-chaos-n3
CLIENT_STATE=/tmp/mesh-chaos-client-state

N1_PID=""
N2_PID=""
N3_PID=""

IS_CLI_AGENT=0
if [[ "$EXECUTOR" == "cli-agent" ]]; then
  IS_CLI_AGENT=1
fi

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

log() { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
err() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; }

epoch_ms() {
  python3 -c 'import time; print(int(time.time()*1000))'
}

sleep_ms() {
  python3 -c "import time; time.sleep(${1}/1000.0)"
}

require_free_ports() {
  local port
  for port in "$@"; do
    if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      err "port $port is already in use — free it before running this chaos suite"
      exit 1
    fi
  done
}

kill_pid() {
  local var="$1"
  local pid="${!var:-}"
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
    printf -v "$var" ''
  fi
}

cleanup() {
  log "Cleaning up…"
  kill_pid N1_PID
  kill_pid N2_PID
  kill_pid N3_PID
  ok "All nodes stopped."
}
trap cleanup EXIT INT TERM

wait_for_node() {
  local pid="$1" port="$2" label="$3"
  printf "  waiting for %s (pid %s) on :%s" "$label" "$pid" "$port"
  local i
  for i in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then
      printf '\n'
      err "$label exited before becoming ready"
      return 1
    fi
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

wait_until_down() {
  local port="$1" label="$2"
  local i
  for i in $(seq 1 20); do
    if ! curl -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  err "$label still responds on :$port"
  return 1
}

start_worker() {
  local label="$1" port="$2" dir="$3" pid_var="$4"
  mkdir -p "$dir"
  local args=(
    start
    --port "$port"
    --data-dir "$dir"
    --log-dir "$LOG_DIR" --log-name "$label"
  )
  if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
    # mesh-client / peer gateway identities ≠ this worker — owned-caller gate needs the hatch.
    args+=(
      --executor cli-agent
      --cli-agent-agent "$CLI_AGENT_NAME"
      --allow-cli-agent-public
      --cli-agent-timeout-seconds 120
    )
  fi
  "$NODE_BIN" "$NODE_CLI" "${args[@]}" >"$dir.log" 2>&1 &
  printf -v "$pid_var" '%s' "$!"
  wait_for_node "${!pid_var}" "$port" "$label"
}

start_gateway_owned() {
  mkdir -p "$N1_DIR"
  local args=(
    start
    --port "$N1_PORT"
    --data-dir "$N1_DIR"
    --peer "http://127.0.0.1:$N3_PORT"
    --peer "http://127.0.0.1:$N2_PORT"
    --log-dir "$LOG_DIR" --log-name n1 --log-level debug
  )
  if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
    args+=(
      --executor cli-agent
      --cli-agent-agent "$CLI_AGENT_NAME"
      --allow-cli-agent-public
      --cli-agent-timeout-seconds 120
    )
  fi
  "$NODE_BIN" "$NODE_CLI" "${args[@]}" >"$N1_DIR.log" 2>&1 &
  N1_PID=$!
  wait_for_node "$N1_PID" "$N1_PORT" "n1"
}

start_gateway_mixed() {
  # N3 owned, N2 public — for C7 private deny.
  mkdir -p "$N1_DIR"
  local args=(
    start
    --port "$N1_PORT"
    --data-dir "$N1_DIR"
    --peer "http://127.0.0.1:$N3_PORT"
    --public-peer "http://127.0.0.1:$N2_PORT"
    --log-dir "$LOG_DIR" --log-name n1 --log-level debug
  )
  if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
    args+=(
      --executor cli-agent
      --cli-agent-agent "$CLI_AGENT_NAME"
      --allow-cli-agent-public
      --cli-agent-timeout-seconds 120
    )
  fi
  "$NODE_BIN" "$NODE_CLI" "${args[@]}" >"$N1_DIR.log" 2>&1 &
  N1_PID=$!
  wait_for_node "$N1_PID" "$N1_PORT" "n1"
}

stop_all_nodes() {
  kill_pid N1_PID
  kill_pid N2_PID
  kill_pid N3_PID
}

wipe_dirs() {
  rm -rf "$N1_DIR" "$N2_DIR" "$N3_DIR" "$CLIENT_STATE"
  mkdir -p "$N1_DIR" "$N2_DIR" "$N3_DIR" "$CLIENT_STATE"
}

start_owned_mesh() {
  wipe_dirs
  start_worker n2 "$N2_PORT" "$N2_DIR" N2_PID
  start_worker n3 "$N3_PORT" "$N3_DIR" N3_PID
  start_gateway_owned
}

chat_out() {
  # stdout only; stderr discarded (sessionId lines).
  "$NODE_BIN" "$CLIENT_CLI" chat "$@" 2>/dev/null
}

chat_try() {
  # Capture exit code + stderr for failure scenarios.
  set +e
  CHAT_OUT=$("$NODE_BIN" "$CLIENT_CLI" chat "$@" 2>"$LOG_DIR/chat-stderr.txt")
  CHAT_RC=$?
  set -e
  CHAT_ERR=$(cat "$LOG_DIR/chat-stderr.txt" 2>/dev/null || true)
}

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

FAIL_COUNT=0
record_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  report_row "$@"
}

record_pass() {
  report_row "$@"
}

# ---------------------------------------------------------------------------
# Build + preflight
# ---------------------------------------------------------------------------

log "Checking build…"
if [[ ! -f "$NODE_CLI" || ! -f "$CLIENT_CLI" ]]; then
  (cd "$REPO_ROOT" && npm run build -w mesh-node -w mesh-client)
fi
ok "Build OK"

if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
  log "cli-agent preflight…"
  if ! command -v acpx >/dev/null 2>&1; then
    err "MESH_CHAOS_EXECUTOR=cli-agent requires acpx on PATH"
    exit 1
  fi
  mkdir -p "$N1_DIR"
  if ! "$NODE_BIN" "$NODE_CLI" doctor --data-dir "$N1_DIR" --check-cli-agent >/dev/null 2>&1; then
    err "mesh-node doctor --check-cli-agent failed"
    exit 1
  fi
  # Claude OAuth: without it, acpx returns Authentication required (fail-fast).
  if [[ "$CLI_AGENT_NAME" == "claude" ]] && command -v claude >/dev/null 2>&1; then
    AUTH_JSON=""
    if command -v timeout >/dev/null 2>&1; then
      AUTH_JSON=$(timeout 8 claude auth status 2>/dev/null || true)
    else
      AUTH_JSON=$(claude auth status 2>/dev/null || true)
    fi
    if ! echo "$AUTH_JSON" | python3 -c 'import sys,json; s=json.load(sys.stdin); raise SystemExit(0 if s.get("loggedIn") else 1)' 2>/dev/null; then
      err "Claude CLI is not logged in (claude auth status → loggedIn:false)"
      err "Fix: run \`claude auth login\` then re-run this script"
      exit 1
    fi
    ok "Claude CLI logged in"
  fi
  ok "acpx + cli-agent doctor OK"
fi

rm -rf "$LOG_DIR"
report_init
require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
ok "Ports free; logs → $LOG_DIR"

# ---------------------------------------------------------------------------
# C1 → C2 → C3 (chained on owned mesh)
# ---------------------------------------------------------------------------

log "=== C1–C3: happy path → kill N3 → revive N3 ==="
t_ready_start=$(epoch_ms)
start_owned_mesh
t_ready=$(( $(epoch_ms) - t_ready_start ))
ok "Mesh ready in ${t_ready}ms"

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

# C3
sleep_ms "$REVIVE_DELAY_MS"
t_rev_start=$(epoch_ms)
log ">>> REVIVING N3 (same data-dir) <<<"
start_worker n3 "$N3_PORT" "$N3_DIR" N3_PID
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

# ---------------------------------------------------------------------------
# C4: kill both workers
# ---------------------------------------------------------------------------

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
start_worker n2 "$N2_PORT" "$N2_DIR" N2_PID
start_worker n3 "$N3_PORT" "$N3_DIR" N3_PID

# ---------------------------------------------------------------------------
# C5: kill gateway N1, then revive
# ---------------------------------------------------------------------------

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
    start_gateway_owned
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

# ---------------------------------------------------------------------------
# C6: client-side failover
# ---------------------------------------------------------------------------

log "=== C6: client --fallback-url after N3 kill ==="
require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
wipe_dirs
start_worker n2 "$N2_PORT" "$N2_DIR" N2_PID
start_worker n3 "$N3_PORT" "$N3_DIR" N3_PID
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

# ---------------------------------------------------------------------------
# C7: private deny when owned worker dead, public survives
# ---------------------------------------------------------------------------

log "=== C7: private work never falls back to public peer ==="
require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
wipe_dirs
start_worker n2 "$N2_PORT" "$N2_DIR" N2_PID
start_worker n3 "$N3_PORT" "$N3_DIR" N3_PID
start_gateway_mixed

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

# ---------------------------------------------------------------------------
# Finish report
# ---------------------------------------------------------------------------

{
  echo
  echo "## Summary"
  echo
  echo "- failures: $FAIL_COUNT"
  echo "- finished: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo
  echo "Audit logs in \`$LOG_DIR\` (content-free)."
} >>"$REPORT"

log "=== Chaos complete ==="
cat "$REPORT"

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  err "$FAIL_COUNT scenario(s) failed — see $REPORT"
  exit 1
fi
ok "All scenarios passed — report at $REPORT"

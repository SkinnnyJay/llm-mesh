# chaos-nodes.sh — node lifecycle and client calls for chaos-local-mesh.sh
# Sourced, not executed.

# shellcheck shell=bash

cleanup() {
  log "Cleaning up…"
  kill_pid N1_PID
  kill_pid N2_PID
  kill_pid N3_PID
  ok "All nodes stopped."
}

# Starts one mesh node and waits for it to answer.
#
#   start_node <label> <port> <data-dir> <pid-var> [extra mesh-node flags...]
#
# Callers differ only in the extra flags they pass, so they pass them through as
# trailing "$@" — safe with no extra flags even on bash 3.2 under `set -u`,
# which an array would not have been.
start_node() {
  local label="$1" port="$2" dir="$3" pid_var="$4"
  shift 4
  mkdir -p "$dir"
  local args=(
    start
    --port "$port"
    --data-dir "$dir"
    --log-dir "$LOG_DIR" --log-name "$label"
    "$@"
  )
  if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
    # mesh-client / peer gateway identities ≠ this node — owned-caller gate needs the hatch.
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

# $1 is how N2 is trusted: --peer for an all-owned mesh, --public-peer for the
# mixed mesh C7 uses to prove private work is denied rather than sent out.
start_gateway() {
  start_node n1 "$N1_PORT" "$N1_DIR" N1_PID \
    --peer "http://127.0.0.1:$N3_PORT" \
    "$1" "http://127.0.0.1:$N2_PORT" \
    --log-level debug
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
  start_node n2 "$N2_PORT" "$N2_DIR" N2_PID
  start_node n3 "$N3_PORT" "$N3_DIR" N3_PID
  start_gateway --peer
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

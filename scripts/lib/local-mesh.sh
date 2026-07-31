# local-mesh.sh — shared helpers for demo/chaos operator scripts
# Source from a script that has already set REPO_ROOT.
#
# Expects: REPO_ROOT
# Optional: NODE_BIN (default: node)

# shellcheck shell=bash

NODE_BIN="${NODE_BIN:-node}"
NODE_CLI="${NODE_CLI:-$REPO_ROOT/apps/mesh-node/dist/cli.js}"
CLIENT_CLI="${CLIENT_CLI:-$REPO_ROOT/apps/mesh-client/dist/cli.js}"

log() { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
err() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; }

epoch_ms() {
  python3 -c 'import time; print(int(time.time()*1000))'
}

sleep_ms() {
  python3 -c "import time; time.sleep(${1}/1000.0)"
}

ensure_mesh_cli_built() {
  if [[ -f "$NODE_CLI" && -f "$CLIENT_CLI" ]]; then
    return 0
  fi
  log "building mesh-node and mesh-client (dist missing)…"
  (cd "$REPO_ROOT" && npm run build -w mesh-node -w mesh-client)
}

require_free_ports() {
  local port
  for port in "$@"; do
    if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      err "port $port is already in use — free it before continuing"
      exit 1
    fi
  done
}

# kill_pid VAR_NAME — kills the PID stored in that variable and clears it.
kill_pid() {
  local var="$1"
  local pid="${!var:-}"
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
    printf -v "$var" ''
  fi
}

# wait_for_node PID PORT LABEL [MAX_TRIES]
# Detects early process death; polls /health every 0.5s.
wait_for_node() {
  local pid="$1" port="$2" label="$3"
  local max_tries="${4:-60}"
  printf "  waiting for %s (pid %s) on :%s" "$label" "$pid" "$port"
  local i
  for i in $(seq 1 "$max_tries"); do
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

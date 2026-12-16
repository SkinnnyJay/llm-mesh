# multihost-probes.sh — what prove-multihost.sh asks the compose topology
# Sourced, not executed.

# shellcheck shell=bash

# Polls a service's logs for a pattern; prints the first capture group.
wait_for_log() {
  local service="$1" pattern="$2" attempts="${3:-90}" i found
  for ((i = 0; i < attempts; i++)); do
    found=$(compose logs --no-log-prefix "$service" 2>/dev/null | sed -n "s|$pattern|\1|p" | head -1)
    if [ -n "$found" ]; then
      printf '%s' "$found"
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_http() {
  local url="$1" label="$2" attempts="${3:-60}" i
  for ((i = 0; i < attempts; i++)); do
    if curl -sf "$url/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  err "timed out waiting for $label at $url"
  return 1
}

# Recreates the gateway with scenario-specific discovery flags.
gateway_with() {
  MESH_GATEWAY_ARGS="$*" compose up -d --force-recreate gateway >/dev/null
  wait_for_http "$GATEWAY_URL" "gateway" || {
    compose logs --no-log-prefix gateway | tail -20 >&2
    return 1
  }
}

chat() {
  node "$CLIENT_CLI" chat --url "$GATEWAY_URL" --message "$1" --session-id "$2" 2>/dev/null
}

node_id_of() {
  node "$NODE_CLI" stats --url "$1" --json | node -e \
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).nodeId))'
}

# Prints the issuer of the checkpoint a node holds for a session, or "none".
# Must not use a pipe with `|| printf` under `set -o pipefail`: a missing
# checkpoint exits 1, the parser still writes "none", then the fallback appends
# another "none" and the caller sees "nonenone".
session_issuer() {
  local raw
  raw=$(node "$CLIENT_CLI" checkpoint get --url "$1" --session-id "$2" \
    --checkpoint-token "$MESH_CHECKPOINT_TOKEN" 2>/dev/null || true)
  node -e 'const s = process.argv[1] ?? "";
    try { process.stdout.write(JSON.parse(s).issuerNodeId) }
    catch { process.stdout.write("none") }' -- "$raw"
}

# The user turns a node's checkpoint holds for a session, comma-separated.
session_prompts() {
  local raw
  raw=$(node "$CLIENT_CLI" checkpoint get --url "$1" --session-id "$2" \
    --checkpoint-token "$MESH_CHECKPOINT_TOKEN" 2>/dev/null || true)
  node -e 'const s = process.argv[1] ?? "";
    try {
      const cp = JSON.parse(s);
      process.stdout.write(cp.recentMessages.filter(m=>m.role==="user").map(m=>m.text).join(","));
    } catch { process.stdout.write("none") }' -- "$raw"
}

peer_count() {
  curl -sf "$GATEWAY_URL/v1/stats" | node -e \
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).peerCount)))'
}

json_string() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' -- "$1"; }

tcp_reach() {
  local from="$1" host="$2" port="$3"
  compose exec -T "$from" node --input-type=commonjs -e "
    const net = require('net');
    const socket = net.connect($port, '$host');
    socket.setTimeout(5000);
    const say = (verdict) => { console.log(verdict); process.exit(0); };
    socket.on('connect', () => say('REACHABLE'));
    socket.on('error', () => say('UNREACHABLE'));
    socket.on('timeout', () => say('UNREACHABLE'));
  " 2>/dev/null | tr -d '\r\n'
}

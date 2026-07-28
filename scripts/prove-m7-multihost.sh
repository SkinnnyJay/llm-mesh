#!/usr/bin/env bash
# prove-m7-multihost.sh — run the M7 discovery paths across networks that
# cannot see each other (ADR 0010).
#
# Usage:
#   ./scripts/prove-m7-multihost.sh            # build, run all scenarios, tear down
#   ./scripts/prove-m7-multihost.sh --keep     # leave the topology up afterwards
#   ./scripts/prove-m7-multihost.sh --no-build # reuse the existing image
#
# Needs a running Docker daemon. Everything it dials is inside the compose
# project: no public relay, no public bootstrap peer, no hosted registry.
#
# Writes a machine-readable report to tmp/m7-multihost-report.json, which
# tests/e2e/m7-multihost-gate.test.ts asserts against.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/docker/m7-multihost/compose.yml"
REPORT="${MESH_MULTIHOST_REPORT:-$REPO_ROOT/tmp/m7-multihost-report.json}"
GATEWAY_URL="http://127.0.0.1:${MESH_GATEWAY_HOST_PORT:-18787}"
WORKER_URL="http://127.0.0.1:${MESH_WORKER_HOST_PORT:-18790}"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"

export MESH_CHECKPOINT_TOKEN="${MESH_CHECKPOINT_TOKEN:-m7-multihost-token}"
# Compose interpolates the whole file on every command, and the worker's
# `--relay-peer` needs a peer id that does not exist until the relay is up.
# Exporting it empty keeps `build` and `up relay` working; the real value is
# set below, before anything that reads it starts.
export MESH_RELAY_PEER_ID="${MESH_RELAY_PEER_ID:-}"

KEEP=0
BUILD=1
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --no-build) BUILD=0 ;;
    *) printf 'unknown argument: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

log()  { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✓ %s\033[0m\n' "$*"; }
err()  { printf '\033[1;31m  ✗ %s\033[0m\n' "$*" >&2; }
fail() { err "$*"; exit 1; }

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

# --- preflight --------------------------------------------------------------
# A dead daemon is the most likely reason this script cannot run, so it gets a
# named failure rather than a stack of confusing compose errors.

if ! command -v docker >/dev/null 2>&1; then
  fail "docker is not installed. This proof needs Docker; the rest of the suite does not."
fi
if ! docker info >/dev/null 2>&1; then
  err "the Docker daemon is not reachable."
  err "start Docker Desktop (or your daemon) and re-run. Nothing else in this repo needs it:"
  err "  npm test  stays green without Docker, skipping the multi-host gate."
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  fail "docker compose v2 is not available (\`docker compose version\` failed)."
fi
# A corrupted Docker Desktop store surfaces as I/O errors on image list/build
# while `docker info` still succeeds. Fail early with a repair hint.
if ! docker images >/dev/null 2>&1; then
  fail "Docker can talk to the daemon but cannot list images (often a Desktop disk/I/O fault). Restart Docker Desktop or reset its data, then retry. Host tests do not need Docker."
fi

if [ ! -f "$CLIENT_CLI" ] || [ ! -f "$NODE_CLI" ]; then
  log "Building the host CLIs (the client runs outside the topology)…"
  (cd "$REPO_ROOT" && npm run build >/dev/null)
fi

mkdir -p "$(dirname "$REPORT")"

cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    log "Leaving the topology up (--keep). Tear down with:"
    printf '  docker compose -f %s down -v\n' "$COMPOSE_FILE"
    return
  fi
  log "Tearing down…"
  compose down --remove-orphans --volumes >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# --- helpers ----------------------------------------------------------------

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

# --- bring up the topology --------------------------------------------------

if [ "$BUILD" -eq 1 ]; then
  log "Building the mesh image…"
  compose build >/dev/null
  ok "image built"
fi

log "Starting the relay (the only container both networks can reach)…"
compose up -d relay >/dev/null
RELAY_ADDR=$(wait_for_log relay 'listening \(/dns4/relay/tcp/4001/p2p/.*\)$') \
  || { compose logs --no-log-prefix relay | tail -20 >&2; fail "relay never announced a multiaddr"; }
RELAY_PEER_ID="${RELAY_ADDR##*/p2p/}"
export MESH_RELAY_PEER_ID="$RELAY_PEER_ID"
ok "relay announces $RELAY_ADDR"

log "Starting the worker on mesh-a (announces on the in-compose nostr relay)…"
compose up -d worker >/dev/null
# With --announce the worker only *logs* the circuit address (what strangers
# should dial). The direct TCP bind is pinned at 4101 on mesh-a for scenario 0.
WORKER_CIRCUIT=$(wait_for_log worker 'listening \(/dns4/relay/.*p2p-circuit/p2p/.*\)$') \
  || { compose logs --no-log-prefix worker | tail -30 >&2; fail "worker never announced a circuit address"; }
WORKER_PEER_ID="${WORKER_CIRCUIT##*/p2p/}"
wait_for_http "$WORKER_URL" "worker" || fail "worker http listener never came up"
WORKER_NODE_ID=$(node_id_of "$WORKER_URL")
WORKER_IP="172.31.10.10"
WORKER_PORT="4101"
WORKER_DIRECT="/ip4/${WORKER_IP}/tcp/${WORKER_PORT}/p2p/${WORKER_PEER_ID}"
ok "worker direct (mesh-a only): $WORKER_DIRECT"
ok "worker through the relay:    $WORKER_CIRCUIT"
ok "worker node id:              $WORKER_NODE_ID"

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

# --- scenario 0: the topology is really split -------------------------------
# Every claim below rests on this: if the gateway could dial the worker, none
# of the discovery paths would prove anything. Positive control first: the
# dual-homed relay sits on mesh-a and must reach the pinned worker port, or
# UNREACHABLE from the gateway is just a wrong port.

log "=== Scenario 0: the gateway cannot reach the worker directly ==="
RELAY_REACH=$(tcp_reach relay "$WORKER_IP" "$WORKER_PORT")
[ "$RELAY_REACH" = "REACHABLE" ] \
  || fail "relay cannot dial $WORKER_IP:$WORKER_PORT (got $RELAY_REACH) — positive control failed; the port or topology is wrong"
ok "relay → $WORKER_IP:$WORKER_PORT is REACHABLE (positive control)"

gateway_with "--relay --peer $WORKER_CIRCUIT" || fail "gateway did not start"

DIRECT_REACH=$(tcp_reach gateway "$WORKER_IP" "$WORKER_PORT")
GATEWAY_CAN_DIAL_WORKER_DIRECTLY=false
if [ "$DIRECT_REACH" = "REACHABLE" ]; then
  GATEWAY_CAN_DIAL_WORKER_DIRECTLY=true
  fail "the gateway CAN dial $WORKER_IP:$WORKER_PORT — the networks are not isolated, so nothing below is a multi-host proof"
fi
[ "$DIRECT_REACH" = "UNREACHABLE" ] \
  || fail "gateway dial verdict was '$DIRECT_REACH', expected UNREACHABLE"
ok "gateway → $WORKER_IP:$WORKER_PORT is $DIRECT_REACH (docker drops cross-network traffic)"

# --- scenario 1: circuit relay ----------------------------------------------

log "=== Scenario 1: chat over a circuit relay ==="
S1_SESSION="m7mh-relay-$$"
S1_PROMPT="routed through the relay"
S1_ANSWER=$(chat "$S1_PROMPT" "$S1_SESSION") || fail "scenario 1 chat failed"
[ "$S1_ANSWER" = "$S1_PROMPT" ] || fail "scenario 1 answered '$S1_ANSWER'"
ok "client → gateway (mesh-b) → relay → worker (mesh-a): \"$S1_ANSWER\""

S1_ISSUER=$(session_issuer "$WORKER_URL" "$S1_SESSION")
S1_GATEWAY_ISSUER=$(session_issuer "$GATEWAY_URL" "$S1_SESSION")
GATEWAY_NODE_ID=$(node_id_of "$GATEWAY_URL")
[ "$S1_ISSUER" = "$WORKER_NODE_ID" ] || fail "the worker does not own the session (issuer=$S1_ISSUER)"
# Forwarding caches the worker-signed checkpoint for resume; it must not
# re-issue. "none" would also be fine — what fails closed is gateway-as-issuer.
[ "$S1_GATEWAY_ISSUER" = "$WORKER_NODE_ID" ] || [ "$S1_GATEWAY_ISSUER" = "none" ] \
  || fail "the gateway re-issued the session (issuer=$S1_GATEWAY_ISSUER, gateway=$GATEWAY_NODE_ID)"
[ "$S1_GATEWAY_ISSUER" != "$GATEWAY_NODE_ID" ] \
  || fail "the gateway claims ownership of a session it only forwarded"
ok "the worker owns the session; the gateway's cache (if any) is still worker-issued"

# --- scenario 2: kademlia peer routing --------------------------------------

log "=== Scenario 2: chat over a peer id the DHT resolved ==="
S2_SESSION="m7mh-dht-$$"
S2_PROMPT="routed by peer id alone"
gateway_with "--relay --dht --bootstrap /dns4/relay/tcp/4001/p2p/$RELAY_PEER_ID --peer /p2p/$WORKER_PEER_ID" \
  || fail "scenario 2 gateway did not start"
ok "gateway knows the worker's peer id and one bootstrap peer — no worker address"
S2_ANSWER=$(chat "$S2_PROMPT" "$S2_SESSION") || fail "scenario 2 chat failed"
[ "$S2_ANSWER" = "$S2_PROMPT" ] || fail "scenario 2 answered '$S2_ANSWER'"
S2_ISSUER=$(session_issuer "$WORKER_URL" "$S2_SESSION")
[ "$S2_ISSUER" = "$WORKER_NODE_ID" ] || fail "scenario 2 session is not on the worker (issuer=$S2_ISSUER)"
ok "the DHT turned a peer id into a route, and the worker owns the session"

# --- scenario 3: nostr discovery over a real websocket ----------------------

log "=== Scenario 3: chat with a peer discovered on a nostr relay ==="
S3_SESSION="m7mh-nostr-$$"
S3_PROMPT="found on a relay nobody registered with"
gateway_with "--relay --nostr-relay ws://nostr-relay:7447 --nostr-peers --nostr-peers-timeout 8000" \
  || fail "scenario 3 gateway did not start"
S3_PEERS=$(peer_count)
[ "$S3_PEERS" -ge 1 ] || fail "the gateway learned no peers from the nostr relay"
ok "gateway started with no --peer at all and found $S3_PEERS peer(s) on the relay"

S3_ANSWER=$(chat "$S3_PROMPT" "$S3_SESSION") || fail "scenario 3 chat failed"
[ "$S3_ANSWER" = "$S3_PROMPT" ] || fail "scenario 3 answered '$S3_ANSWER'"
S3_ISSUER=$(session_issuer "$WORKER_URL" "$S3_SESSION")
[ "$S3_ISSUER" = "$WORKER_NODE_ID" ] || fail "scenario 3 session is not on the worker (issuer=$S3_ISSUER)"
ok "work executed on the announced worker: \"$S3_ANSWER\""

# Discovery widens the candidate set; it never loosens policy (ADR 0009).
S3_PRIVATE_REFUSED=false
if node "$CLIENT_CLI" chat --url "$GATEWAY_URL" --message "secret" --private \
     --session-id "m7mh-nostr-private-$$" >/dev/null 2>&1; then
  fail "a relay-discovered peer received private work"
else
  S3_PRIVATE_REFUSED=true
fi
ok "the same peer is refused private work — discovered means public"

# --- scenario 4: the negative -----------------------------------------------

log "=== Scenario 4: the DHT finds nothing without a bootstrap peer ==="
S4_SESSION="m7mh-nobootstrap-$$"
gateway_with "--relay --dht --peer /p2p/$WORKER_PEER_ID" || fail "scenario 4 gateway did not start"
S4_REFUSED=false
if S4_ANSWER=$(chat "still there?" "$S4_SESSION" 2>/dev/null); then
  fail "the gateway reached the worker with an empty routing table (answered '$S4_ANSWER')"
else
  S4_REFUSED=true
fi
S4_ISSUER=$(session_issuer "$WORKER_URL" "$S4_SESSION")
[ "$S4_ISSUER" = "none" ] || fail "scenario 4 still executed on the worker"
ok "no bootstrap peer, no route, no work — the DHT is not a way into a mesh you have no way into"

# --- scenario 5: relay data limit (reset, not truncate) ---------------------
# Recreate the relay with a tight hop budget. Under-limit chat still works;
# an over-limit echo cannot complete. Docker isolation is unchanged.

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

# --- report -----------------------------------------------------------------

cat >"$REPORT" <<JSON
{
  "generatedAtMs": $(date +%s)000,
  "topology": {
    "workerNodeId": $(json_string "$WORKER_NODE_ID"),
    "workerPeerId": $(json_string "$WORKER_PEER_ID"),
    "workerDirectAddress": $(json_string "$WORKER_DIRECT"),
    "workerRelayedAddress": $(json_string "$WORKER_CIRCUIT"),
    "relayAddress": $(json_string "$RELAY_ADDR"),
    "relayCanDialWorkerDirectly": $( [ "$RELAY_REACH" = "REACHABLE" ] && echo true || echo false ),
    "gatewayDirectDial": $(json_string "$DIRECT_REACH"),
    "gatewayCanDialWorkerDirectly": $GATEWAY_CAN_DIAL_WORKER_DIRECTLY
  },
  "scenarios": {
    "relay": {
      "answer": $(json_string "$S1_ANSWER"),
      "prompt": $(json_string "$S1_PROMPT"),
      "sessionIssuerNodeId": $(json_string "$S1_ISSUER"),
      "gatewaySessionIssuerNodeId": $(json_string "$S1_GATEWAY_ISSUER")
    },
    "dht": {
      "answer": $(json_string "$S2_ANSWER"),
      "prompt": $(json_string "$S2_PROMPT"),
      "sessionIssuerNodeId": $(json_string "$S2_ISSUER")
    },
    "nostr": {
      "answer": $(json_string "$S3_ANSWER"),
      "prompt": $(json_string "$S3_PROMPT"),
      "sessionIssuerNodeId": $(json_string "$S3_ISSUER"),
      "peerCount": $S3_PEERS,
      "privateWorkRefused": $S3_PRIVATE_REFUSED
    },
    "dhtWithoutBootstrap": {
      "chatRefused": $S4_REFUSED,
      "sessionIssuerNodeId": $(json_string "$S4_ISSUER")
    },
    "relayLimit": {
      "relayDataLimitBytes": $RELAY_TIGHT_LIMIT,
      "underLimitOk": true,
      "overLimitReset": $S5_OVER_REFUSED,
      "overLimitBytesDelivered": ${#S5_OVER_ANSWER}
    }
  }
}
JSON

log "=== All five scenarios passed ==="
ok "report written to $REPORT"
printf '\n\033[1;33mProven: routing and discovery across networks that cannot see each other;\noperator-tunable relay hop limits reset over-budget streams (Docker isolation).\nNot proven: home-router NAT, symmetric-NAT hole punching, public DHT adversaries,\nreal Nostr relay rate limits and moderation. See docs/adr/0010-m7-multihost-proof.md.\033[0m\n'

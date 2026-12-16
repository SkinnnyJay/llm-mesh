# multihost-scenarios.sh — the topology bring-up and relay, DHT and nostr scenarios
# Sourced, not executed.

# shellcheck shell=bash

start_relay() {
  log "Starting the relay (the only container both networks can reach)…"
  compose up -d relay >/dev/null
  RELAY_ADDR=$(wait_for_log relay 'listening \(/dns4/relay/tcp/4001/p2p/.*\)$') \
    || { compose logs --no-log-prefix relay | tail -20 >&2; fail "relay never announced a multiaddr"; }
  RELAY_PEER_ID="${RELAY_ADDR##*/p2p/}"
  export MESH_RELAY_PEER_ID="$RELAY_PEER_ID"
  ok "relay announces $RELAY_ADDR"
}

start_worker() {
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
}

# Every claim below rests on this: if the gateway could dial the worker, none
# of the discovery paths would prove anything. Positive control first: the
# dual-homed relay sits on mesh-a and must reach the pinned worker port, or
# UNREACHABLE from the gateway is just a wrong port.
scenario_isolation() {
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
}

scenario_relay() {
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
}

scenario_dht() {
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
}

scenario_nostr() {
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
}

scenario_no_bootstrap() {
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
}

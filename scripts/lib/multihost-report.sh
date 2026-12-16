# multihost-report.sh — the machine-readable report and closing summary
# Sourced, not executed.

# shellcheck shell=bash

write_report() {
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
}

print_summary() {
  log "=== All five scenarios passed ==="
  ok "report written to $REPORT"
  printf '\n\033[1;33mProven: routing and discovery across networks that cannot see each other;\noperator-tunable relay hop limits reset over-budget streams (Docker isolation).\nNot proven: home-router NAT, symmetric-NAT hole punching, public DHT adversaries,\nreal Nostr relay rate limits and moderation. See docs/adr/0010-multihost-proof.md.\033[0m\n'
}

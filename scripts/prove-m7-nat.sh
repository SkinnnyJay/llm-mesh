#!/usr/bin/env bash
# prove-m7-nat.sh — opt-in gate for the two-host AutoNAT / DCUtR / relay proof.
#
# This proof requires two physical hosts behind separate NAT devices.
# Docker multi-host isolation is NOT sufficient to prove home-router NAT
# traversal or DCUtR hole punching. See scripts/prove-m7-nat.md for the full
# operator runbook and ADR 0007 for the reasoning.
#
# Usage:
#   ./scripts/prove-m7-nat.sh                               # skips (MESH_NAT_LIVE not set)
#   MESH_NAT_LIVE=1 ./scripts/prove-m7-nat.sh               # prints checklist + exits 2
#   MESH_NAT_LIVE=1 MESH_NAT_OPERATOR_CONFIRMED=1 \
#     ./scripts/prove-m7-nat.sh                             # exits 0 (operator confirmed)

set -euo pipefail

log()  { printf '\n\033[1;34m%s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m  ! %s\033[0m\n' "$*"; }
err()  { printf '\033[1;31m  ✗ %s\033[0m\n' "$*" >&2; }

# ---------------------------------------------------------------------------
# Skip guard — default path for npm test / CI
# ---------------------------------------------------------------------------

if [ "${MESH_NAT_LIVE:-0}" != "1" ]; then
  warn "MESH_NAT_LIVE is not set — skipping NAT proof (requires two hosts behind separate routers)."
  warn "See scripts/prove-m7-nat.md for the operator runbook."
  exit 0
fi

# ---------------------------------------------------------------------------
# Live path — print checklist and verify local prerequisites
# ---------------------------------------------------------------------------

log "=== M7 NAT proof — live mode ==="
warn "This proof is MANUAL. Docker multi-host isolation does not simulate home-router NAT."
warn "See scripts/prove-m7-nat.md and docs/adr/0007-nat-traversal-autonat-dcutr.md."

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_CLI="$REPO_ROOT/apps/mesh-node/dist/cli.js"
CLIENT_CLI="$REPO_ROOT/apps/mesh-client/dist/cli.js"

log "Checking local prerequisites…"

if ! command -v node >/dev/null 2>&1; then
  err "node is not in PATH"
  exit 2
fi
ok "node $(node --version)"

if [ ! -f "$NODE_CLI" ]; then
  err "mesh-node CLI not built at $NODE_CLI — run: npm run build"
  exit 2
fi
ok "mesh-node CLI found"

if [ ! -f "$CLIENT_CLI" ]; then
  err "mesh-client CLI not built at $CLIENT_CLI — run: npm run build"
  exit 2
fi
ok "mesh-client CLI found"

# Optional: note Docker status without requiring it
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  ok "Docker is available (not required for NAT proof, but useful for the relay host)"
else
  warn "Docker not available or not running — that is fine; the relay can run as a plain process"
fi

log "=== Checklist ==="
printf '
  You must complete ALL of the following steps manually on two separate hosts
  behind different NAT devices before confirming this proof:

  [ ] 1. Relay host is publicly reachable (fixed IP or forwarded port).
  [ ] 2. Relay started: mesh-node start --transport libp2p --relay-server --insecure-dev
  [ ] 3. RELAY_ADDR noted from relay logs (/ip4/<IP>/tcp/<PORT>/p2p/<PEER_ID>).
  [ ] 4. Node A started behind NAT A: --relay --relay-peer $RELAY_ADDR --autonat --dcutr
  [ ] 5. WORKER_CIRCUIT noted from Node A logs (p2p-circuit address).
  [ ] 6. Node B started behind NAT B: --relay --relay-peer $RELAY_ADDR --peer $WORKER_CIRCUIT --autonat --dcutr
  [ ] 7. mesh-client chat from Node B completes successfully.
  [ ] 8. Node B logs show DCUtR upgrade event (or confirm symmetric NAT if not).
  [ ] 9. AutoNAT verdict logged by both nodes.
  [ ] 10. Policy still enforced (private-work refusal still holds).

  See scripts/prove-m7-nat.md for the full runbook with commands.

'

# ---------------------------------------------------------------------------
# Operator confirmation required — cannot be automated
# ---------------------------------------------------------------------------

if [ "${MESH_NAT_OPERATOR_CONFIRMED:-0}" != "1" ]; then
  err "Verification incomplete."
  err "Complete the checklist above, then re-run with:"
  err "  MESH_NAT_LIVE=1 MESH_NAT_OPERATOR_CONFIRMED=1 ./scripts/prove-m7-nat.sh"
  err ""
  err "Do NOT set MESH_NAT_OPERATOR_CONFIRMED=1 unless you have physically verified"
  err "each checklist item on two hosts behind separate NAT devices."
  exit 2
fi

ok "MESH_NAT_OPERATOR_CONFIRMED=1 — operator has confirmed manual verification."
ok "AutoNAT / DCUtR two-host proof recorded."
printf '\n\033[1;33mProven (operator-confirmed): AutoNAT and DCUtR are wired up and were\nverified on real two-host NAT hardware by the operator.\nNot auto-proven: symmetric-NAT fallback, CGN behaviour, public bootstrap pool.\nSee scripts/prove-m7-nat.md and docs/adr/0007-nat-traversal-autonat-dcutr.md.\033[0m\n'
exit 0

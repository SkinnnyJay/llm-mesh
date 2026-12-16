#!/usr/bin/env bash
# chaos-local-mesh.sh — operator demo: timed kill / revive on a 3-node mesh
#
# Usage:
#   ./scripts/chaos-local-mesh.sh
#   MESH_CHAOS_EXECUTOR=cli-agent MESH_CLI_AGENT_NAME=claude ./scripts/chaos-local-mesh.sh
#
# Behavioral gates live in tests/e2e/three-node-failover-gate.test.ts; timing/revive
# budgets in tests/evals/. This script is for humans. Default executor is fake.
# Report: .logs/chaos/report.md (content-free audit logs).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-mesh.sh
source "$REPO_ROOT/scripts/lib/local-mesh.sh"
# shellcheck source=lib/chaos-nodes.sh
source "$REPO_ROOT/scripts/lib/chaos-nodes.sh"
# shellcheck source=lib/chaos-report.sh
source "$REPO_ROOT/scripts/lib/chaos-report.sh"
# shellcheck source=lib/chaos-preflight.sh
source "$REPO_ROOT/scripts/lib/chaos-preflight.sh"
# shellcheck source=lib/chaos-gateway-scenarios.sh
source "$REPO_ROOT/scripts/lib/chaos-gateway-scenarios.sh"
# shellcheck source=lib/chaos-client-scenarios.sh
source "$REPO_ROOT/scripts/lib/chaos-client-scenarios.sh"
LOG_DIR="${MESH_LOG_DIR:-$REPO_ROOT/.logs/chaos}"
REPORT="$LOG_DIR/report.md"

KILL_DELAY_MS="${MESH_CHAOS_KILL_DELAY_MS:-500}"
REVIVE_DELAY_MS="${MESH_CHAOS_REVIVE_DELAY_MS:-1000}"
EXECUTOR="${MESH_CHAOS_EXECUTOR:-fake}"
CLI_AGENT_NAME="${MESH_CLI_AGENT_NAME:-claude}"

# Distinct from demo-local-mesh.sh ports.
# Same escape hatch as demo-local-mesh.sh: shift the block rather than edit
# each port. MESH_CHAOS_PORT_BASE=9500 ./scripts/chaos-local-mesh.sh
PORT_BASE="${MESH_CHAOS_PORT_BASE:-9877}"

N1_PORT=$((PORT_BASE))
N2_PORT=$((PORT_BASE + 13))
N3_PORT=$((PORT_BASE + 14))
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

trap cleanup EXIT INT TERM

FAIL_COUNT=0
log "Checking build…"
ensure_mesh_cli_built
ok "Build OK"

if [[ "$IS_CLI_AGENT" -eq 1 ]]; then
  preflight_cli_agent
fi

rm -rf "$LOG_DIR"
report_init
require_free_ports "$N1_PORT" "$N2_PORT" "$N3_PORT"
ok "Ports free; logs → $LOG_DIR"

log "=== C1–C3: happy path → kill N3 → revive N3 ==="
t_ready_start=$(epoch_ms)
start_owned_mesh
t_ready=$(( $(epoch_ms) - t_ready_start ))
ok "Mesh ready in ${t_ready}ms"

scenario_c1
scenario_c2
scenario_c3
scenario_c4
scenario_c5
scenario_c6
scenario_c7

report_summary

log "=== Chaos complete ==="
cat "$REPORT"

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  err "$FAIL_COUNT scenario(s) failed — see $REPORT"
  exit 1
fi
ok "All scenarios passed — report at $REPORT"

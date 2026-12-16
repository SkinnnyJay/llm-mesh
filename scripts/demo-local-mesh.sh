#!/usr/bin/env bash
# demo-local-mesh.sh — local two-node + kill-failover demo
#
# Usage: ./scripts/demo-local-mesh.sh
#
# Phase 1 demonstrates two-node routing: client → gateway A → worker B.
# Phase 2 demonstrates kill-node failover: chat on B, kill B, rehydrate
# onto a fresh node C, continue the same session.
# Phase 3 demonstrates the three-node layout: client only ever dials gateway
# N1, work runs on N3, N3 dies, and N1 rehydrates N2 from its checkpoint cache
# so the transcript continues without client-side failover.
#
# Every process writes a markdown audit log to .logs/<name>.md. Those logs are
# content-free: events, ids, and error codes, never prompts or answers.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-mesh.sh
source "$REPO_ROOT/scripts/lib/local-mesh.sh"
# shellcheck source=lib/demo-two-node.sh
source "$REPO_ROOT/scripts/lib/demo-two-node.sh"
# shellcheck source=lib/demo-three-node.sh
source "$REPO_ROOT/scripts/lib/demo-three-node.sh"
LOG_DIR="${MESH_LOG_DIR:-$REPO_ROOT/.logs}"

# Fixed ports keep the narration readable, but they collide with whatever else
# the machine happens to be running. Shift the whole block instead of editing
# six numbers: MESH_DEMO_PORT_BASE=9200 ./scripts/demo-local-mesh.sh
PORT_BASE="${MESH_DEMO_PORT_BASE:-8787}"

NODE_A_PORT=$((PORT_BASE))
NODE_B_PORT=$((PORT_BASE + 1))
NODE_C_PORT=$((PORT_BASE + 2))
NODE_A_DIR=/tmp/mesh-demo-node-a
NODE_B_DIR=/tmp/mesh-demo-node-b
NODE_C_DIR=/tmp/mesh-demo-node-c
CHECKPOINT_FILE=/tmp/mesh-demo-checkpoint.json

# Phase 3 uses the operator layout: one gateway plus two workers.
NODE_N1_PORT=$((PORT_BASE))
NODE_N2_PORT=$((PORT_BASE + 3))
NODE_N3_PORT=$((PORT_BASE + 4))
NODE_N1_DIR=/tmp/mesh-demo-node-n1
NODE_N2_DIR=/tmp/mesh-demo-node-n2
NODE_N3_DIR=/tmp/mesh-demo-node-n3

NODE_A_PID=""
NODE_B_PID=""
NODE_C_PID=""
NODE_N1_PID=""
NODE_N2_PID=""
NODE_N3_PID=""

cleanup() {
  log "Cleaning up…"
  kill_pid NODE_A_PID
  kill_pid NODE_B_PID
  kill_pid NODE_C_PID
  kill_pid NODE_N1_PID
  kill_pid NODE_N2_PID
  kill_pid NODE_N3_PID
  rm -f "$CHECKPOINT_FILE"
  ok "All nodes stopped."
}
trap cleanup EXIT INT TERM

log "Checking build…"
ensure_mesh_cli_built
ok "Build OK"

rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
ok "Markdown logs will be written to $LOG_DIR"

phase_one_start
phase_one_chat
phase_two_start
phase_two_failover
phase_three_start
phase_three_first_turn
phase_three_failover
phase_four_audit_logs

log "=== Demo complete ==="
ok "Phase 1 (two-node route): client→A, A routes to B, B executes"
ok "Phase 2 (auto-failover): chat --fallback-url C; B dies; session continues on C automatically"
ok "Phase 3 (three-node N3→N2): client→N1 only; N3 dies; N1 rehydrates N2 from checkpoint cache"
ok "Phase 4 (audit logs): per-process markdown in $LOG_DIR, no prompt text"

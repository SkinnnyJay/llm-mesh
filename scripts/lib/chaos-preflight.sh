# chaos-preflight.sh — cli-agent checks that run before chaos-local-mesh.sh starts nodes
# Sourced, not executed.

# shellcheck shell=bash

require_claude_login() {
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
}

preflight_cli_agent() {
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
  require_claude_login
  ok "acpx + cli-agent doctor OK"
}

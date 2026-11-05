#!/usr/bin/env bash
# typecheck.sh — validate every TypeScript project without npm lifecycle hooks.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TSC="${MESH_TSC_BIN:-$ROOT/node_modules/.bin/tsc}"
projects=(
  packages/domain/tsconfig.json
  packages/protocol/tsconfig.json
  packages/identity/tsconfig.json
  packages/logging/tsconfig.json
  packages/observability/tsconfig.json
  packages/sessions/tsconfig.json
  packages/node-core/tsconfig.json
  packages/client-core/tsconfig.json
  packages/testing/tsconfig.json
  packages/attest/tsconfig.json
  packages/metrics/tsconfig.json
  packages/sdk/tsconfig.json
  adapters/session-sqlite/tsconfig.json
  adapters/admin-http/tsconfig.json
  adapters/transport-http/tsconfig.json
  adapters/transport-libp2p/tsconfig.json
  adapters/executor-ollama/tsconfig.json
  adapters/executor-cli-agent/tsconfig.json
  adapters/discovery-mdns/tsconfig.json
  adapters/discovery-nostr/tsconfig.json
  apps/mesh-node/tsconfig.json
  apps/mesh-client/tsconfig.json
  apps/mesh-inspector/tsconfig.json
  apps/mesh-admin/tsconfig.json
  devtools/mesh-lab/tsconfig.json
  devtools/mesh-lab/tsconfig.web.json
  # The test tree. No package tsconfig covers it — they all include src/** only,
  # so test files were checked by nothing until this project existed.
  tsconfig.tests.json
)

for project in "${projects[@]}"; do
  "$TSC" -p "$project" --noEmit
done

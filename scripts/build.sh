#!/usr/bin/env bash
# build.sh — default topo build; optionally include mesh-lab when MESH_LAB_BUILD=1
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export MESH_TOPO_BUILD=1
npm run build:topo
if [[ "${MESH_LAB_BUILD:-}" == "1" ]]; then
  echo "MESH_LAB_BUILD=1 — building mesh-lab…"
  npm run lab:build
fi

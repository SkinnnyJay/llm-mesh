#!/usr/bin/env bash
# Removes TypeScript emit and incremental caches so the next build is honest.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
find . \
  \( -path './node_modules' -o -path './.git' -o -path './.worktrees' \) -prune -o \
  \( -type d -name dist -o -name 'tsconfig.tsbuildinfo' -o -name '*.tsbuildinfo' \) \
  -print0 | while IFS= read -r -d '' path; do
  rm -rf "$path"
done
echo "cleaned dist/ and *.tsbuildinfo"

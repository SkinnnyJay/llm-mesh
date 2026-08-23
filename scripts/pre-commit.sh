#!/usr/bin/env bash
# Local gate, run before a commit lands.
#
# CI does not run on this repository, so this is the only automated check there
# is. It deliberately runs the fast gates rather than the full `npm run verify`:
# a hook that takes four minutes is a hook people disable. Run `npm run verify`
# yourself before opening a pull request.
#
# Enable:  git config core.hooksPath .githooks
# Skip once: git commit --no-verify
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

step() { printf '\033[1;34m==> %s\033[0m\n' "$1"; }

step "typecheck"
npm run --silent lint

step "unit tests"
npx vitest run --project default --silent

step "doc gates"
node scripts/check-doc-links.mjs
node scripts/check-test-count.mjs
node scripts/check-test-coverage.mjs

printf '\033[1;32m✓ pre-commit gate passed\033[0m\n'
printf 'Run `npm run verify` before opening a pull request.\n'

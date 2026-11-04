#!/usr/bin/env bash
# verify-fresh.sh — honest clean-room check from a dirty tree.
#
# Usage: ./scripts/verify-fresh.sh
#        npm run verify
#
# Wipes TypeScript emit + incremental caches (not node_modules), reinstalls
# from the lockfile, builds, typechecks, and runs the full vitest suite.
# Does not require Docker or Cosign. Multi-host Docker proof is separate:
#   ./scripts/prove-m7-multihost.sh

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }

log "clean dist/ and *.tsbuildinfo (stale tsbuildinfo alone makes tsc emit nothing)"
npm run clean

log "npm ci"
npm ci

log "build"
npm run build

log "typecheck"
npm run typecheck

# --no-install: if the local binary were missing, plain npx would fetch an
# unrelated registry package called `biome` and run it.
log "biome (bans useEffect)"
npx --no-install biome lint

# Separate from typecheck.sh so that script stays a plain "tsc every project"
# loop: a project only checks files its include patterns reach, and this catches
# a test file that lands somewhere none of them do.
log "test-file typecheck coverage"
node scripts/check-test-coverage.mjs

log "doc links"
node scripts/check-doc-links.mjs

log "full test suite"
npm test

log "attest sign→verify (local, no Cosign)"
node - <<'EOF'
import { createWebCryptoIdentity } from "./packages/identity/dist/index.js";
import { signManifest } from "./packages/attest/dist/index.js";
import { createHash } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";

const distContent = Buffer.from("dummy-dist-content-for-ci");
const distSha256 = createHash("sha256").update(distContent).digest("hex");
const identity = await createWebCryptoIdentity();
const signed = await signManifest(identity, {
  version: 1,
  packageName: "@mesh/node-core",
  packageVersion: "0.0.0",
  distSha256,
});
writeFileSync("ci-signed-manifest.json", JSON.stringify(signed, null, 2));
writeFileSync("ci-dummy-dist.bin", distContent);
EOF
node scripts/verify-release-manifest.mjs --manifest ci-signed-manifest.json
node scripts/verify-release-manifest.mjs --manifest ci-signed-manifest.json --dist ci-dummy-dist.bin
rm -f ci-signed-manifest.json ci-dummy-dist.bin

log "CLI smoke"
node apps/mesh-node/dist/cli.js --help >/dev/null
node apps/mesh-client/dist/cli.js --help >/dev/null
DATA="$(mktemp -d)"
node apps/mesh-node/dist/cli.js doctor --data-dir "$DATA" >/dev/null
rm -rf "$DATA"

ok "fresh verify passed (Docker multi-host proof not included)"
printf 'Optional next: ./scripts/demo-local-mesh.sh\n'
printf 'Optional next: ./scripts/prove-m7-multihost.sh  (needs healthy Docker)\n'

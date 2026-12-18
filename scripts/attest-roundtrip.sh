#!/usr/bin/env bash
# attest-roundtrip.sh — sign a manifest with a throwaway key, then verify it.
#
# Usage: ./scripts/attest-roundtrip.sh
#
# Exercises the @mesh/attest sign and verify path (ADR 0003) against built
# packages, with no Cosign. Run from CI and from `npm run verify`. Needs
# `npm run build` first. Leaves no files behind.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

WORK="$WORK" node --input-type=module - <<'JS'
import { createWebCryptoIdentity } from "./packages/identity/dist/index.js";
import { signManifest } from "./packages/attest/dist/index.js";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

const work = process.env.WORK;
const distContent = Buffer.from("dummy-dist-content-for-ci");
const distSha256 = createHash("sha256").update(distContent).digest("hex");
const identity = await createWebCryptoIdentity();
const signed = await signManifest(identity, {
  version: 1,
  packageName: "@mesh/node-core",
  packageVersion: "0.0.0",
  distSha256,
});
writeFileSync(path.join(work, "manifest.json"), JSON.stringify(signed, null, 2));
writeFileSync(path.join(work, "dist.bin"), distContent);
JS

node scripts/verify-release-manifest.mjs --manifest "$WORK/manifest.json"
node scripts/verify-release-manifest.mjs --manifest "$WORK/manifest.json" --dist "$WORK/dist.bin"

#!/usr/bin/env node
/**
 * Verify a signed release manifest produced by @mesh/attest.
 *
 * Usage:
 *   node scripts/verify-release-manifest.mjs --manifest <signed.json> [--dist <file>]
 *
 * Exits 0 on success, 1 on failure.
 *
 * In CI, the production Cosign/Sigstore keyless path is a follow-up once
 * releases are published. This script covers the @mesh/attest Ed25519 path.
 */

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    manifest: { type: "string" },
    dist: { type: "string" },
  },
});

if (!values.manifest) {
  process.stderr.write("error: --manifest <path> is required\n");
  process.exit(1);
}

// Dynamic import so the script works from the repo root after build.
const { verifySignedManifest, assertManifestMatchesDist } = await import(
  "../packages/attest/dist/index.js"
);

let manifestRaw;
try {
  manifestRaw = await readFile(values.manifest, "utf8");
} catch (e) {
  process.stderr.write(`error: cannot read manifest: ${e.message}\n`);
  process.exit(1);
}

let signed;
try {
  signed = JSON.parse(manifestRaw);
} catch (e) {
  process.stderr.write(`error: manifest is not valid JSON: ${e.message}\n`);
  process.exit(1);
}

if (values.dist) {
  let distBytes;
  try {
    distBytes = await readFile(values.dist);
  } catch (e) {
    process.stderr.write(`error: cannot read dist file: ${e.message}\n`);
    process.exit(1);
  }

  const actual = createHash("sha256").update(distBytes).digest("hex");
  const result = await assertManifestMatchesDist(signed, distBytes);
  if (!result.ok) {
    process.stderr.write(`error: manifest/dist mismatch: ${result.error.message}\n`);
    process.stderr.write(`  dist sha256: ${actual}\n`);
    process.exit(1);
  }
  process.stdout.write(`ok  manifest verified (dist sha256 matches)\n`);
} else {
  const result = await verifySignedManifest(signed);
  if (!result.ok) {
    process.stderr.write(`error: manifest verification failed: ${result.error.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`ok  manifest signature verified\n`);
}

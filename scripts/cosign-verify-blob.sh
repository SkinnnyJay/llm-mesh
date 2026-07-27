#!/usr/bin/env bash
# cosign-verify-blob.sh — verify a published llm-mesh release artifact
#
# Usage:
#   ./scripts/cosign-verify-blob.sh <artifact.tar.gz> <artifact.bundle>
#
# Prerequisites:
#   - cosign installed (https://docs.sigstore.dev/cosign/system_config/installation/)
#   - The artifact tarball and its .bundle file (both downloadable from the
#     GitHub Actions run or GitHub Release assets).
#
# What this verifies:
#   - The bundle was issued by the GitHub Actions OIDC provider (Sigstore Fulcio).
#   - The signing workflow was release-attest.yml in this repository.
#   - The artifact bytes match the blob that was signed.
#   - The signature appears in the public Rekor transparency log.
#
# This covers the supply-chain / operator-facing layer.
# For mesh-level manifest verification (Ed25519, @mesh/attest), use:
#   node scripts/verify-release-manifest.mjs --manifest <signed.json>
#
# See docs/adr/0003-release-attestation.md for the two-layer design.

set -euo pipefail

ARTIFACT="${1:-}"
BUNDLE="${2:-}"

if [[ -z "$ARTIFACT" || -z "$BUNDLE" ]]; then
  echo "Usage: $0 <artifact.tar.gz> <artifact.bundle>" >&2
  exit 1
fi

if ! command -v cosign &>/dev/null; then
  echo "error: cosign is not installed." >&2
  echo "Install: https://docs.sigstore.dev/cosign/system_config/installation/" >&2
  exit 1
fi

# Prefer MESH_REPO; otherwise derive owner/repo from the git origin remote.
if [[ -z "${MESH_REPO:-}" ]]; then
  origin="$(git remote get-url origin 2>/dev/null || true)"
  if [[ "$origin" =~ github\.com[:/]([^/]+/[^/]+)(\.git)?$ ]]; then
    MESH_REPO="${BASH_REMATCH[1]%.git}"
  fi
fi
if [[ -z "${MESH_REPO:-}" ]]; then
  echo "error: MESH_REPO is required (e.g. MESH_REPO=acme/llm-mesh), or set git remote origin." >&2
  exit 1
fi
REPO="$MESH_REPO"

echo "Verifying artifact: $ARTIFACT"
echo "Bundle:             $BUNDLE"
echo "Repository:         $REPO"
echo ""

COSIGN_EXPERIMENTAL=1 cosign verify-blob \
  --bundle "$BUNDLE" \
  --certificate-identity-regexp \
    "https://github.com/${REPO}/.github/workflows/release-attest.yml@refs/.*" \
  --certificate-oidc-issuer \
    "https://token.actions.githubusercontent.com" \
  "$ARTIFACT"

echo ""
echo "ok  artifact verified via Cosign keyless (Sigstore)"

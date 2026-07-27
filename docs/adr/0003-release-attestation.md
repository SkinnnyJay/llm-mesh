# ADR 0003 — Release attestation: Ed25519 mesh manifests + Cosign keyless

**Status:** Accepted  
**Date:** 2026-07-26  
**Deciders:** project design  

## Context

Two distinct trust audiences exist:

1. **Mesh nodes at runtime** — a node rehydrating a session or admitting a peer needs to know that the software it is running matches what the operator signed.  The relevant artifact is a small JSON manifest (package name, version, dist SHA-256) signed with the node's own Ed25519 key via `@mesh/attest`.

2. **Operators / downstream consumers** — when a release tarball is published to GitHub, an external party needs to verify that the artifact was produced by this repository's CI pipeline and was not tampered with in transit.  The relevant tool is a supply-chain attestation from a transparency log.

These are complementary, not alternatives.  Collapsing them into one mechanism would either force runtime nodes to carry Sigstore verification logic (heavy, network-dependent) or leave published releases with only an internal signature that operators cannot verify without running the whole `@mesh/attest` stack.

## Decision

### Layer 1 — Mesh manifests (Ed25519, `@mesh/attest`)

- Used by: `mesh-node doctor --require-manifest`, CI (`attest.yml`), session rehydration.  
- Artifact: `SignedManifest` JSON (`{ manifest, signature, publicKey }`).  
- Key: the node's own Ed25519 identity key (or an ephemeral key in CI).  
- Verification: `node scripts/verify-release-manifest.mjs --manifest <file> [--dist <file>]`.  
- Runs on: every push + pull request (`attest.yml`).  
- No external network dependency; verifiable offline.

### Layer 2 — Supply-chain attestation (Cosign keyless, Sigstore)

- Used by: operators verifying a published release artifact.  
- Artifact: `release-artifact.tar.gz` (built `packages/*/dist` trees) + `release-artifact.bundle` (Cosign bundle including the Fulcio certificate and Rekor log entry).  
- Key: none persisted — Cosign obtains a short-lived certificate from Fulcio bound to the GitHub Actions OIDC token.  Certificate and signature are recorded in the Rekor public transparency log.  
- Verification: `MESH_REPO=<owner>/<repo> ./scripts/cosign-verify-blob.sh release-artifact.tar.gz release-artifact.bundle` (or omit `MESH_REPO` when `git remote origin` points at the publishing GitHub repo).  
- Runs on: `release: [published]` + `workflow_dispatch` (`release-attest.yml`).  
- Requires a GitHub-hosted runner with `id-token: write` permission; does not run in dev.
- CI verify step binds identity via `${{ github.repository }}` (no hardcoded slug).

### What each layer is NOT

- Layer 1 does not provide supply-chain guarantees for external operators; it is an internal integrity check.  
- Layer 2 does not authenticate individual inference requests or session envelopes; Cosign is not in the hot path.

### Layer 3 — SLSA build provenance (GitHub Attestations, best-effort)

- Used by: operators verifying that a release artifact was built by this repo's CI pipeline, with SLSA-grade provenance.
- Artifact: SLSA provenance statement attached to `release-artifact.tar.gz` via GitHub's Artifact Attestations API.
- Runs on: same `release-attest.yml` workflow, after the Cosign step. Marked `continue-on-error: true` — self-hosted runners without OIDC or repos without `attestations: write` skip it silently.
- Verification: `gh attestation verify release-artifact.tar.gz -R <owner>/<repo>` (requires `gh` CLI).
- **CI-only.** SLSA provenance depends on GitHub's OIDC token and Attestations API; it cannot be produced or verified offline. This is acceptable because it supplements (not replaces) Layers 1 and 2 — the local-only path remains fully functional via Ed25519 manifests and Cosign keyless.

## Consequences

- The `attest.yml` CI workflow and `@mesh/attest` package are unchanged.  
- `release-attest.yml` is a new separate workflow; it does not run on PRs and does not affect the developer inner loop.  
- Operators who want to verify a published artifact install `cosign` (no mesh stack required) and run `cosign-verify-blob.sh` with `MESH_REPO` set.  
- Operators who prefer GitHub-native tooling can use `gh attestation verify` instead — both paths are available.
- `mesh-node doctor --require-manifest <path> --dist <file>` verifies the Ed25519 manifest against dist bytes at runtime (Layer 1). Layer 2/3 are CI-only and not available at runtime.

## Rejected alternatives

- **Cosign keyless for runtime mesh manifests.** Requires network access to Sigstore in the hot path and couples runtime trust to an external CA. Violates invariant 1 (no required central service).  
- **Ed25519 `@mesh/attest` for release artifacts only.** Produces a signature that external operators cannot verify without the full TypeScript stack; not idiomatic for supply-chain use.  
- **SLSA provenance as the only supply-chain layer.** GitHub Attestations require the `gh` CLI and network access to the Attestations API. Cosign keyless remains because its bundles can be verified offline once downloaded.

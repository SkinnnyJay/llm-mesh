# ADR 0004 — Pluggable attestation: software evidence now, hardware roots later

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design  

## Context

ADR 0003 covers *release* attestation: what the operator published. It says nothing about what a node claims at runtime — its platform, its Node.js version, which executor it is about to run a prompt on. A peer deciding whether to send work needs that runtime picture, and today it has no way to ask for it.

The honest version of that answer needs hardware: a TPM quote or an SGX report can bind claims to measured boot state. Neither is available in this POC (both need a platform binding plus a verifier for a vendor certificate chain), and inventing a fake one would violate the "claims ≠ facts" invariant in the worst way — by making a self-report look like a proof.

The risk of waiting is that attestation gets bolted on later as a special case in the admission path. The risk of shipping something now is that a signed self-report gets mistaken for a hardware guarantee.

## Decision

Ship the **interface** now with a **software** backend, and keep hardware kinds reserved but unimplemented.

- `@mesh/protocol` owns the wire shape: `AttestationEvidenceSchema` (`protocol`, `kind`, `nodeId`, `publicKey`, `issuedAtMs`, `claims`, `signature`) and the `AttestationProvider` interface (`issue()` / `verify()`). `kind` is `"software" | "tpm" | "sgx"`; claims are a bounded `Record<string, string>` (≤ 32 entries, ≤ 64-char names, ≤ 512-char values).
- `@mesh/attest` owns the backends. `createSoftwareAttestationProvider({ identity, claims })` signs the evidence with the node's Ed25519 identity over JCS-canonical bytes — the same construction as checkpoints and release manifests. It reports `platform` and `nodeVersion` by default; callers merge in their own claims (`mesh-node start` adds `executor` and `transport`).
- `verify` takes `unknown`, re-parses against the schema, re-derives the node id from the public key that signed, and refuses any `kind` it cannot actually check. A software provider handed `kind: "tpm"` returns `false` rather than passing it through.
- `createTpmAttestationProvider()` and `createSgxAttestationProvider()` exist and throw `not implemented`. They mark the seam so the eventual backend is a factory swap, not a redesign.
- Surfaces: `mesh-node doctor` reports `ok attest software <claims>` (advisory by default, fatal under `--require-attestation`), and a running node serves its evidence at `GET /v1/attestation`.

## Consequences

- A peer can fetch signed evidence today and pin the node id it verifies against. That is authentication of the speaker plus tamper-evidence on the claims — nothing more.
- Software evidence is **not** admitted as a policy input. Nothing in placement, trust, or admission reads it yet; wiring it in would be a decision about which claims are worth acting on, and that decision waits for a backend whose claims are worth acting on.
- Hardware evidence, when it lands, reuses the schema, the canonical bytes, the doctor row, and the HTTP route. Only the factory and the verifier change.
- `issuedAtMs` is carried on the wire. **Update 2026-07-28:** software `verify` *can* enforce `maxAgeMs`, `expectedChallenge`, and a per-provider replay guard when a caller opts in (`docs/superpowers/specs/2026-07-28-attestation-challenge-response-spec.md`). Advisory `GET /v1/attestation` still issues unchallenged evidence. **Update 2026-07-29:** `mesh-client attest` and opt-in `chat --require-attestation` consume `verify(…, { expectedChallenge, maxAgeMs })` before prompt egress. Admission / placement still do not read attestation — freshness/challenge are operator-facing, not an enforced placement fact.

## Rejected alternatives

- **A single `attested: boolean` on capabilities.** Collapses self-report and hardware proof into one flag — exactly the "claims ≠ facts" failure the invariants forbid.
- **Wait for real TPM support before defining anything.** Leaves the callers (doctor, HTTP route, future policy gate) to be designed under deadline pressure alongside the hardware binding.
- **Emulate a TPM in software for the POC.** Produces evidence that looks hardware-rooted and is not. Strictly worse than an honest `kind: "software"`.
- **Put the provider in `@mesh/node-core`.** Attestation backends are adapters over platform facilities; core would end up importing them. `@mesh/attest` already owns signature-bearing artifacts.

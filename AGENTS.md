# Agent guide

Invariants and conventions for this repository. They bind human contributors and
automated tools alike. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers setup and the
pull request process. `CLAUDE.md` is a one-line pointer to this file, so there is one
set of conventions.

This repository builds a **decentralized AI compute mesh**: protocol + TypeScript runtime for discovering AI nodes, admitting work under local policy, routing inference, streaming results, and recovering sessions — with **no required central service**.

Read [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) before adding a feature. Do not add dependencies that are not listed in [`docs/LIBRARIES.md`](docs/LIBRARIES.md) without an ADR.

---

## North star

First compelling demo:

> Client streams on owned Node B → Node B dies → owned Node A rehydrates a signed portable checkpoint → same session continues → no duplicated acknowledged tokens → policy unchanged.

Do not build marketplaces, global reputation, blockchains, KV-cache transfer, or confidential-inference claims.

---

## Non-negotiable invariants

1. **No required central service** — static peers + direct links must always work.  
2. **Claims ≠ facts** — never collapse self-report, observation, crypto proof, and attestation into one `trusted` boolean.  
3. **Trust is local** — allow/deny lists and local policy always win; bundles are advice.  
4. **Privacy is a placement constraint** — transport encryption does not hide prompts from the executor.  
5. **Policy before plaintext** — never send prompt content outbound until policy admits the candidate.  
6. **Adapters stay out of core** — core packages define interfaces; adapters implement them.  
7. **No custom crypto protocols** — Ed25519 + established transports (TLS / Noise / etc.).  
8. **Failover must not weaken policy.**  
9. **Observability is content-free by default** — never log prompts, outputs, secrets, or raw checkpoints.  
10. **Protocol stays language-portable** — another language should be able to speak the wire format.

---

## Design constraints

- Core is `packages/*`; it never imports `adapters/*`. Apps wire adapters in at bootstrap.
- Nostr, libp2p and Zustand stay out of core.
- Validate with Zod at every public factory, manager and boundary; trust the types inside. KISS at the edge; strictness at wire, trust and admission boundaries.
- Logs are structured Pino, redacted.
- Placement is a **library every node runs locally**, not a scheduler service. Nodes may disagree on observations; correctness comes from admission + retry, not global consensus.

---

## How to work in this repo

### Research before code

- For foundational choices, write or update an ADR under `docs/adr/` before implementing.  
- Validate library versions and security properties before locking them in.  
- Prefer small vertical slices over broad unfinished abstractions.  
- Keep refused and unproven features listed in [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) so scope does not leak into the POC.

### TDD (value-added only)

Write tests that:

- Define behavior  
- Protect security / protocol invariants  
- Prove adapter interchangeability  
- Exercise failure handling  
- Make refactors safe  

Avoid tests that only mirror TypeScript types, assert private call order, or chase coverage.

Loop: smallest failing behavioral test → smallest implementation → refactor → negatives/boundaries → contract/property tests for extension points → ADR when a test encodes architecture.

### Interfaces first

Extension points that exist today are interfaces with real adapters (Executor, DiscoveryProvider, PeerTransport, IdentityProvider, AttestationProvider, SessionStore). Placement today is a local library helper (`TrustProfile` owned/public), not a `PolicyEngine` / `TrustEngine` port — do not invent those names in new code until an ADR defines them. Contract test suites exist for **Executor**, **PeerTransport**, **SessionStore** and replay memory (in `packages/testing`); other ports use focused unit/integration tests until interchangeability needs a shared suite.

### Package discipline

- Dependencies point inward toward domain contracts.  
- Extract a package only when the extraction rules in `docs/SETUP.md` are met.  
- No junk-drawer `utils`.  
- Prefer branded IDs (`NodeId`, `SessionId`, …), string unions over TS enums for wire values, and typed `Result` for expected protocol failures.

---

## Scope

libp2p + GossipSub, Nostr discovery, the cli-agent executor, OTel, and the read-only inspector are **off-by-default adapters and apps**. Extending them is fine; inventing marketplaces, tokens, or a `PolicyEngine` that does not exist is not.

---

## Testing & eval gates

- Pyramid: unit → contract → integration → e2e → property/fuzz → resilience.  
- Required E2E: one-node, two-node, dropped-node, policy denial, invalid signature, attestation gate.  
- Merge gates: architecture (no central requirement, no adapter imports in core), security (authn, replay, bounded schemas), reliability (failover), maintainability (fast unit tests, actionable failures, `mesh-node doctor`).

Prefer deterministic tests: fake clock, seeded RNG, no fixed ports, cleanup on failure, dump traces without prompt text.

---

## Security posture (assume hostile peers)

Treat public nodes as hostile until local policy says otherwise. Reject as cheaply and early as possible. Current order: schema parse → expiry → replay → signature → policy digest → local deny / grant / `localOnly` (`packages/node-core/src/admission.ts`), then rate and concurrency limits → replay claim → execute (`sender-gates.ts`, `handle-envelope.ts`). Quotas come after authentication so an unauthenticated flood cannot use up a sender's allowance.

Threat classes that matter early: Sybil, eclipse, capability fraud, prompt theft, replay, exhaustion, malicious discovery/relays, checkpoint tampering, reputation poisoning.

---

## Forbidden shortcuts

- Required hosted registry / central scheduler  
- Core importing adapters  
- Signing with non-canonical `JSON.stringify`  
- Equating “signed claim” with “enforced behavior”  
- Silent policy downgrade on failover  
- Logging prompt/model output by default  
- Unbounded `Promise.all` over peer lists  
- Inventing crypto handshakes  
- Shipping marketplace / token / global reputation
- Weakening default config for convenience without an explicit dev flag  
- **`useEffect`, in any form.** Not `import { useEffect }`, not an alias, not `React.useEffect`. Derive the value during render; do the work in the event handler that caused it; or subscribe to the outside system from a module outside React (see `devtools/mesh-lab/src/web/lib/feed.ts`). Biome enforces this in `npm run lint`, the pre-commit hook and `npm run verify` ([ADR 0023](docs/adr/0023-biome-bans-useeffect.md)). Do not disable the rule, add an ignore comment, or reach for `useLayoutEffect` as a substitute. Effects that synchronise state after the fact cause double fetches, stale closures and state that disagrees with itself.

---

## Commands

```bash
npm run clean              # wipe dist/ + *.tsbuildinfo (required after deleting dist alone)
npm ci
npm run build
npm run typecheck
npm test                   # full vitest suite (packages + adapters + apps + e2e)
npm run verify             # clean → ci → build → typecheck → lint → doc gates → test → smoke
npx vitest run <path>      # one test file; build first

npm run test:unit          # vitest --project default (no e2e/evals)
npm run test:e2e           # vitest --project e2e (tests/e2e/**)
npm run test:contract      # vitest --project contract (adapter interchangeability gate)
npm run test:security
npm run test:evals         # vitest --project evals (timing/revive budgets)
npm run lint               # typecheck, Biome, repeated-string and shell-size checks
npm run format             # apply Biome formatting and safe fixes

npm run mesh-node -- start --port 8787
npm run mesh-client -- ping --url http://127.0.0.1:8787
npm run mesh-node -- doctor --data-dir ./.mesh-data

./scripts/demo-local-mesh.sh           # failover demo (no Docker)
./scripts/chaos-local-mesh.sh          # timed kill/revive chaos + .logs/chaos/report.md
./scripts/prove-multihost.sh           # Docker multi-network proof (needs healthy Docker)
```

Run `npm run verify` before reporting a code change done. It does not check the test count: after adding or removing tests, update the number in `docs/SETUP.md` (`node scripts/check-test-count.mjs`, run by CI and the pre-commit hook).

---

## When stuck

1. Re-read the invariants in this file and `docs/LIMITATIONS.md`.
2. Prefer the narrower vertical slice that still moves the failover demo forward.
3. If a design choice is foundational, stop and write an ADR before coding.

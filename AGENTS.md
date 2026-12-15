# Agent guide

Conventions for AI coding assistants working in this repository. Human
contributors want [`CONTRIBUTING.md`](CONTRIBUTING.md) instead; this file
exists because agents need the invariants stated explicitly rather than
inferred, and because a tool that reads one file should read the right one.

This repository builds a **decentralized AI compute mesh**: protocol + TypeScript runtime for discovering AI nodes, admitting work under local policy, routing inference, streaming results, and recovering sessions — with **no required central service**.

Read [`docs/GOAL.md`](docs/GOAL.md) and [`docs/LIBRARIES.md`](docs/LIBRARIES.md) before writing code. Do not add dependencies outside the adopt matrix in `docs/LIBRARIES.md` without an ADR.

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

## Stack (POC)

| Layer | Choice |
|---|---|
| Language | TypeScript |
| Runtime | Node.js |
| Binaries | `mesh-node` + `mesh-client` (shared packages) |
| Executor | Fake (default), Ollama, CLI agent |
| Transport | HTTP + SSE / chunked streaming (Fastify) |
| Discovery | Static/loopback → mDNS → optional Nostr relays → libp2p DHT |
| Persistence | SQLite default; memory adapter for unit/contract tests |
| Identity | Ed25519; signed envelopes |
| Validation | Zod at every public factory/manager/boundary; trust inside |
| Tests | Vitest + fast-check; contract suites per interface |
| Logs | Pino (structured, redacted) |
| Libs | See `docs/LIBRARIES.md` — Nostr/libp2p/Zustand not in core |

Delivery phases: **harness-first → CLI delight → protocol fortress**.  
Transport ladder: **in-process → HTTP/SSE (protocol proof) → LAN multi-node → libp2p/P2P**. HTTP is a middle stop; goal stays decentralized.  
KISS at the edge; strictness at wire, trust, and admission boundaries.

---

## Architecture sketch

```text
mesh-client ──HTTP/SSE──► mesh-node ──Executor──► Fake / Ollama
                              │
                    SessionStore (SQLite) + IdentityProvider
Thin pkgs: protocol · domain · identity · sessions · node-core · client-core · testing
```

Placement is a **library every node runs locally**, not a scheduler service. Nodes may disagree on observations; correctness comes from admission + retry, not global consensus.

---

## How to work in this repo

### Research before code

- For foundational choices, write or update an ADR under `docs/adr/` before implementing.  
- Validate library versions and security properties before locking them in.  
- Prefer small vertical milestones over broad unfinished abstractions.  
- Keep a visible deferred-features list so scope does not leak into the POC.

### TDD (value-added only)

Write tests that:

- Define behavior  
- Protect security / protocol invariants  
- Prove adapter interchangeability  
- Exercise failure handling  
- Make safe refactors for humans and agents  

Avoid tests that only mirror TypeScript types, assert private call order, or chase coverage.

Loop: smallest failing behavioral test → smallest implementation → refactor → negatives/boundaries → contract/property tests for extension points → ADR when a test encodes architecture.

### Interfaces first

Extension points that exist today are interfaces with real adapters (Executor, DiscoveryProvider, PeerTransport, IdentityProvider, AttestationProvider, SessionStore). Placement today is a local library helper (`TrustProfile` owned/public), not a `PolicyEngine` / `TrustEngine` port — do not invent those names in new code until an ADR defines them. Contract test suites exist for **Executor** and **PeerTransport**; other ports use focused unit/integration tests until interchangeability needs a shared suite.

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
- Merge gates: architecture (no central requirement, no adapter imports in core), security (authn, replay, bounded schemas), reliability (failover), agent-friendly (fast unit tests, actionable failures, `mesh-node doctor`).

Prefer deterministic tests: fake clock, seeded RNG, no fixed ports, cleanup on failure, dump traces without prompt text.

---

## Security posture (assume hostile peers)

Treat public nodes as hostile until local policy says otherwise. Admission order: cheap rejects first (frame size → parse → version → expiry → replay → signature → rate limit → schema → policy → resources → execute).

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
- **`useEffect`, in any form.** Not `import { useEffect }`, not an alias, not `React.useEffect`. Derive the value during render; do the work in the event handler that caused it; or subscribe to the outside system from a module outside React (see `devtools/mesh-lab/src/web/lib/feed.ts`). Biome enforces this in `npm run lint`, the pre-commit hook and `npm run verify` ([ADR 0023](docs/adr/0023-biome-bans-useeffect.md)). Do not disable the rule, add an ignore comment, or reach for `useLayoutEffect` as a substitute  

---

## Commands

```bash
npm run clean              # wipe dist/ + *.tsbuildinfo (required after deleting dist alone)
npm ci
npm run build
npm run typecheck
npm test                   # full vitest suite (packages + adapters + apps + e2e)
npm run verify             # clean → ci → build → typecheck → test → attest smoke

npm run test:unit          # vitest --project default (no e2e/evals)
npm run test:e2e           # vitest --project e2e (tests/e2e/**)
npm run test:contract      # vitest --project contract (adapter interchangeability gate)
npm run test:security
npm run test:evals         # vitest --project evals (timing/revive budgets)
npm run lint               # typecheck, then Biome (its only rule bans useEffect)

npm run mesh-node -- start --port 8787
npm run mesh-client -- ping --url http://127.0.0.1:8787
npm run mesh-node -- doctor --data-dir ./.mesh-data

./scripts/demo-local-mesh.sh           # failover demo (no Docker)
./scripts/chaos-local-mesh.sh          # timed kill/revive chaos + .logs/chaos/report.md
./scripts/prove-m7-multihost.sh        # Docker multi-network proof (needs healthy Docker)
```

---

## When stuck

1. Re-read the invariants in this file and `docs/GOAL.md`.
2. Prefer the narrower vertical slice that still moves the failover demo forward.
3. If a design choice is foundational, stop and write an ADR before coding.

# Agent guide

Conventions for AI coding assistants working in this repository. Human
contributors want [`CONTRIBUTING.md`](CONTRIBUTING.md) instead; this file
exists because agents need the invariants stated explicitly rather than
inferred, and because a tool that reads one file should read the right one.

It sits at the repository root because that is where coding agents look for it:
`AGENTS.md` is the convention Codex and a growing number of tools read, and
`CLAUDE.md` alongside it points here for Claude Code. Cursor reads
`.cursor/rules/` instead, which carries a condensed copy of the invariants.

This repository builds a **decentralized AI compute mesh**: protocol + TypeScript runtime for discovering AI nodes, admitting work under local policy, routing inference, streaming results, and recovering sessions — with **no required central service**.

Read `GOAL.md`, `specs/2026-07-25-llm-mesh-design.md`, `LIBRARIES.md`, and `archive/research/research-02.md` before writing code. Do not add dependencies outside the adopt matrix in `LIBRARIES.md` without an ADR.

---

1. Think Before Coding
Don't assume. Don't hide confusion. Surface tradeoffs.

Before implementing:

State your assumptions explicitly. If uncertain, ask.
If multiple interpretations exist, present them - don't pick silently.
If a simpler approach exists, say so. Push back when warranted.
If something is unclear, stop. Name what's confusing. Ask.
2. Simplicity First
Minimum code that solves the problem. Nothing speculative.

No features beyond what was asked.
No abstractions for single-use code.
No "flexibility" or "configurability" that wasn't requested.
No error handling for impossible scenarios.
If you write 200 lines and it could be 50, rewrite it.
Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

3. Surgical Changes
Touch only what you must. Clean up only your own mess.

When editing existing code:

Don't "improve" adjacent code, comments, or formatting.
Don't refactor things that aren't broken.
Match existing style, even if you'd do it differently.
If you notice unrelated dead code, mention it - don't delete it.
When your changes create orphans:

Remove imports/variables/functions that YOUR changes made unused.
Don't remove pre-existing dead code unless asked.
The test: Every changed line should trace directly to the user's request.

4. Goal-Driven Execution
Define success criteria. Loop until verified.

Transform tasks into verifiable goals:

"Add validation" → "Write tests for invalid inputs, then make them pass"
"Fix the bug" → "Write a test that reproduces it, then make it pass"
"Refactor X" → "Ensure tests pass before and after"
For multi-step tasks, state a brief plan:

1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

These guidelines are working if: fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

## North star

First compelling demo:

> Client streams on owned Node B → Node B dies → owned Node A rehydrates a signed portable checkpoint → same session continues → no duplicated acknowledged tokens → policy unchanged.

Until that works, do not build marketplaces, global reputation, blockchains, KV-cache transfer, or confidential-inference claims.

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
| Executor | Fake until M1 green → Ollama next (before two-node) |
| Transport | HTTP + SSE / chunked streaming (Fastify) |
| Discovery | Static/loopback → mDNS → optional Nostr relays → libp2p DHT |
| Persistence | SQLite default; memory adapter for unit/contract tests |
| Identity | Ed25519; `--insecure-dev` ladder only; M1 exit = signed |
| Validation | Zod at every public factory/manager/boundary; trust inside |
| Tests | Vitest + fast-check; contract suites per interface |
| Logs | Pino (structured, redacted) |
| Libs | See `LIBRARIES.md` — Nostr/libp2p/Zustand not in core/M1 |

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

- For foundational choices, write or update an ADR under `adr/` before implementing.  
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
- Extract a package only when the extraction rules in `SETUP.md` are met.  
- No junk-drawer `utils`.  
- Prefer branded IDs (`NodeId`, `SessionId`, …), string unions over TS enums for wire values, and typed `Result` for expected protocol failures.

---

## Milestone focus (do not skip ahead)

| M | Focus | Exit |
|---|---|---|
| 0 | Spec, ADRs, threat skim, agent guide | Happy path unambiguous |
| 1a | Harness, identity, HTTP, fake executor | In-process stream |
| 1b | Signatures, replay, SQLite sessions | **M1 done** (signed + durable) |
| 1c | CLI delight (`mesh-node` / `mesh-client`) | Dev loop feels good |
| 1d | Ollama adapter (same Executor contract) | Real local model chat |
| 2 | Protocol goldens, trace, journal harden | Fortress begins |
| 3 | Static→mDNS, placement, two-node | A routes; B executes |
| 4 | Leases, checkpoints, failover | Kill node; continue |
| 5 | Trust + policy | Private code stays off public nodes |
| 6+ | Attestation, P2P, public profiles | Per design spec |

Harness before two-node. Do not skip to marketplace or a required public mesh service.

**Shipped later / optional (not “skip ahead” forbidden):** libp2p + GossipSub, Nostr discovery, cli-agent executor, OTel, and the read-only inspector exist as **off-by-default adapters/apps**. Extending them is fine; inventing marketplaces, tokens, or a `PolicyEngine` that does not exist yet is not.

---

## Testing & eval gates

- Pyramid: unit → contract → integration → e2e → property/fuzz → resilience.  
- Required E2E: one-node, two-node, dropped-node, policy denial, invalid signature, attestation gate.  
- Merge gates: architecture (no central requirement, no adapter imports in core), security (authn, replay, bounded schemas), reliability (failover), agent-friendly (fast unit tests, actionable failures, `mesh node doctor`).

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
- Shipping marketplace / token / global reputation before M4 demo  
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

./scripts/demo-local-mesh.sh           # M3+M4+N3 north-star demo (no Docker)
./scripts/chaos-local-mesh.sh          # timed kill/revive chaos + .logs/chaos/report.md
./scripts/prove-m7-multihost.sh        # Docker multi-network proof (needs healthy Docker)
```

---

## When stuck

1. Re-read invariants in this file and `GOAL.md`.  
2. Check `archive/research/research-02.md` §33 open questions and §37 agent instructions.  
3. Prefer the narrower vertical slice that still moves the failover demo forward.  
4. If a design choice is foundational, stop and write an ADR before coding.

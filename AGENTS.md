# Agent guide

This repository builds a decentralized AI compute mesh: a protocol and TypeScript runtime for discovering AI nodes, admitting work under local policy, routing inference, streaming results, and recovering sessions, with no required central service. These rules bind human contributors and automated tools alike. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers setup and the pull request process, [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) lists what is refused or unproven, and [`docs/LIBRARIES.md`](docs/LIBRARIES.md) lists the approved dependencies. `CLAUDE.md` is a one-line pointer to this file, so there is one set of conventions.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:

- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them. Don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:

- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it. Don't delete it.

When your changes create orphans:

- Remove imports, variables and functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:

- "Add validation" becomes "Write tests for invalid inputs, then make them pass".
- "Fix the bug" becomes "Write a test that reproduces it, then make it pass".
- "Refactor X" becomes "Ensure tests pass before and after".

For multi-step tasks, state a brief plan:

```text
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

These guidelines are working if there are fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

---

## North star

First compelling demo:

> Client streams on owned Node B → Node B dies → owned Node A rehydrates a signed portable checkpoint → same session continues → no duplicated acknowledged tokens → policy unchanged.

Do not build marketplaces, global reputation, blockchains, KV-cache transfer, or confidential-inference claims.

---

## Non-negotiable invariants

1. **No required central service**: static peers and direct links must always work.
2. **Claims are not facts**: never collapse self-report, observation, crypto proof, and attestation into one `trusted` boolean.
3. **Trust is local**: allow/deny lists and local policy always win; bundles are advice.
4. **Privacy is a placement constraint**: transport encryption does not hide prompts from the executor.
5. **Policy before plaintext**: never send prompt content outbound until policy admits the candidate.
6. **Adapters stay out of core**: core packages define interfaces; adapters implement them.
7. **No custom crypto protocols**: Ed25519 plus established transports (TLS, Noise, etc.).
8. **Failover must not weaken policy.**
9. **Observability is content-free by default**: never log prompts, outputs, secrets, or raw checkpoints.
10. **Protocol stays language-portable**: another language should be able to speak the wire format.

---

## Repository map and ownership

- `packages/*` is core: `domain`, `protocol`, `identity`, `attest`, `sessions`, `node-core`, `client-core`, `logging`, `observability`, and `testing` (shared contract suites and harnesses).
- `adapters/*` implements core interfaces: `transport-http`, `transport-libp2p`, `discovery-mdns`, `discovery-nostr`, `executor-ollama`, `executor-cli-agent`, `session-sqlite`.
- `apps/*` wires adapters in at bootstrap: `mesh-node`, `mesh-client`, `mesh-inspector`. `devtools/mesh-lab` is the lab UI.
- `tests/` holds cross-package tests: `tests/e2e` (gate tests), `tests/evals` (timing and revive budgets), and repository-level checks.
- `docs/` holds the architecture, setup and configuration docs, and `docs/adr/` the decision records. `scripts/` holds build, check, demo and proof scripts.

---

## Design constraints

- Core is `packages/*`; it never imports `adapters/*`. Apps wire adapters in at bootstrap.
- Nostr, libp2p and Zustand stay out of core.
- Validate with Zod at every public factory, manager and boundary; trust the types inside. Keep the edge simple; be strict at wire, trust and admission boundaries.
- Logs are structured Pino, redacted.
- Placement is a library every node runs locally, not a scheduler service. Nodes may disagree on observations; correctness comes from admission and retry, not global consensus.
- Dependencies point inward toward domain contracts. No junk-drawer `utils`.
- Prefer branded IDs (`NodeId`, `SessionId`, ...), string unions over TS enums for wire values, and a typed `Result` for expected protocol failures.
- Extension points that exist today are interfaces with real adapters: Executor, DiscoveryProvider, PeerTransport, IdentityProvider, AttestationProvider, SessionStore. Placement is a local library helper (`TrustProfile` owned/public), not a `PolicyEngine` or `TrustEngine` port. Do not invent those names in new code until an ADR defines them.
- libp2p + GossipSub, Nostr discovery, the cli-agent executor, OTel, and the read-only inspector are off-by-default adapters and apps. Extending them is fine; inventing marketplaces, tokens, or a `PolicyEngine` that does not exist is not.

---

## Working agreements

- For foundational choices, write or update an ADR under `docs/adr/` before implementing. If a design choice is foundational and no ADR exists, stop and write one before coding.
- Do not add a dependency that is not listed in `docs/LIBRARIES.md` without an ADR. Validate library versions and security properties before locking them in.
- Read `docs/LIMITATIONS.md` before adding a feature, and keep refused and unproven features listed there so scope does not leak into the POC.
- Prefer small vertical slices over broad unfinished abstractions, and the narrower slice that still moves the failover demo forward.
- Extract a package only when the extraction rules in `docs/SETUP.md` are met.
- Write interfaces first. Contract test suites exist for Executor, PeerTransport, SessionStore and replay memory (in `packages/testing`); other ports use focused unit and integration tests until interchangeability needs a shared suite.
- Test-driven, value-added only. Write tests that define behavior, protect security and protocol invariants, prove adapter interchangeability, exercise failure handling, or make refactors safe. Avoid tests that mirror TypeScript types, assert private call order, or chase coverage. Loop: smallest failing behavioral test, smallest implementation, refactor, negatives and boundaries, contract or property tests for extension points, and an ADR when a test encodes architecture.
- Prefer deterministic tests: fake clock, seeded RNG, no fixed ports, cleanup on failure, traces dumped without prompt text.

---

## Validation and evidence

Commands (`npm ci` needs a network; the rest run from the repo root):

```bash
npm run clean              # wipe dist/ and *.tsbuildinfo (required after deleting dist alone)
npm ci                     # install from the lockfile
npm run build
npm run typecheck          # builds, then typechecks every project
npm run lint               # typecheck, Biome, repeated-string and shell-size checks
npm run format             # apply Biome formatting and safe fixes
npm run format:check       # Biome format check, no writes
npm test                   # full vitest suite (packages, adapters, apps, e2e)
npx vitest run <path>      # one test file; build first
npm run verify             # clean, ci, build, typecheck, lint rules, test-coverage and doc-link gates, test, attest round trip, CLI smoke

npm run test:unit          # vitest --project default (no e2e or evals)
npm run test:e2e           # vitest --project e2e (tests/e2e/**)
npm run test:contract      # vitest --project contract (adapter interchangeability gate)
npm run test:security
npm run test:evals         # vitest --project evals (timing and revive budgets)

node scripts/check-doc-links.mjs
node scripts/check-test-count.mjs

npm run mesh-node -- start --port 8787
npm run mesh-client -- ping --url http://127.0.0.1:8787
npm run mesh-node -- doctor --data-dir ./.mesh-data

./scripts/demo-local-mesh.sh           # failover demo (no Docker)
./scripts/chaos-local-mesh.sh          # timed kill/revive chaos, writes .logs/chaos/report.md
./scripts/prove-multihost.sh           # Docker multi-network proof (needs healthy Docker)
```

What each proves:

- `npm run verify` is the clean-room check: it wipes build output, reinstalls, builds, typechecks, runs the lint rules, the test-coverage and doc-link gates, the full suite, the attest round trip and a CLI smoke. It does not run the Docker multi-host proof and does not check the test count. Run it before reporting a code change done.
- `npm run lint` and the pre-commit hook (`scripts/pre-commit.sh`, slow by design) run typecheck and Biome, the default test project, and the doc-link, test-count and test-coverage gates.
- `test:contract` shows that adapters are interchangeable; `test:e2e` runs the gate tests (one-node, two-node, dropped-node, policy denial, invalid signature, attestation gate); `test:evals` checks timing and revive budgets.

Rules for evidence:

- Never call a check you did not run, or could not run, a pass. The Docker multi-host proof, live Ollama, NAT, Nostr and CLI-agent paths need their environment; if it is missing, say the check was not run.
- Record failed, blocked and unrun checks in your report, with the reason.
- A flaky test is never skipped, retried until green, or patched with a sleep. Find the cause, or delete the test and say why.
- Check the current repository state before trusting a saved plan or earlier notes.
- A mock or a single test is not an end-to-end claim. Say what was exercised and what was not.
- After adding or removing tests, update the test count in `docs/SETUP.md`; `node scripts/check-test-count.mjs` (run by CI and the pre-commit hook) checks it.
- Merge gates: architecture (no central requirement, no adapter imports in core), security (authn, replay, bounded schemas), reliability (failover), maintainability (fast unit tests, actionable failures, `mesh-node doctor`). The test pyramid runs unit, contract, integration, e2e, property/fuzz, resilience.

---

## Security posture (assume hostile peers)

Treat public nodes as hostile until local policy says otherwise. Reject as cheaply and early as possible. Current order: schema parse, expiry, replay, signature, policy digest, local deny / grant / `localOnly` (`packages/node-core/src/admission.ts`), then rate and concurrency limits, replay claim, execute (`sender-gates.ts`, `handle-envelope.ts`). Quotas come after authentication so an unauthenticated flood cannot use up a sender's allowance.

Threat classes that matter early: Sybil, eclipse, capability fraud, prompt theft, replay, exhaustion, malicious discovery and relays, checkpoint tampering, reputation poisoning.

---

## Forbidden shortcuts

- Required hosted registry or central scheduler
- Core importing adapters
- Signing with non-canonical `JSON.stringify`
- Equating a signed claim with enforced behavior
- Silent policy downgrade on failover
- Logging prompt or model output by default
- Unbounded `Promise.all` over peer lists
- Inventing crypto handshakes
- Shipping marketplace, token or global reputation features
- Weakening default config for convenience without an explicit dev flag
- **`useEffect`, in any form.** Not `import { useEffect }`, not an alias, not `React.useEffect`. Derive the value during render; do the work in the event handler that caused it; or subscribe to the outside system from a module outside React (see `devtools/mesh-lab/src/web/lib/feed.ts`). Biome enforces this in `npm run lint`, the pre-commit hook and `npm run verify` ([ADR 0023](docs/adr/0023-biome-bans-useeffect.md)). Do not disable the rule, add an ignore comment, or reach for `useLayoutEffect` as a substitute. Effects that synchronise state after the fact cause double fetches, stale closures and state that disagrees with itself.

---

## Communication and workflow

- Explain outcomes and remaining work plainly.
- Ask only for information you are missing, or for decisions that belong to the user.
- A request for research, a plan, review, local changes, a commit, a PR, a merge or a deployment has the scope it states. Do not assume one includes the others.
- Each push needs the owner's yes.
- Do not write personal memory or message other people without explicit authorization.
- Commit subjects follow Conventional Commits (see `CONTRIBUTING.md`).
- A protocol or wire change needs an ADR and a `CHANGELOG.md` entry.
- When stuck, re-read the invariants in this file and `docs/LIMITATIONS.md`.

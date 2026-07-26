# LLM Mesh

Local-first, zero-trust **decentralized AI compute mesh**: discover owned nodes, admit work under local policy, route inference, stream results, and recover sessions — **with no required central service**.

> **North star:** Start a streamed chat on one owned node. Kill that node. Another owned peer rehydrates a signed portable checkpoint and continues the same session — no duplicated acknowledged tokens, policy unchanged.

## Status

**Milestone 5 complete (POC) — private work stays off public nodes.** Peers carry a trust profile, prompts carry a sensitivity, and a gateway refuses to forward private work to a public peer instead of leaking it or silently running it locally. Milestone 4's north-star demo still runs: a client chats on node B, B is killed, and a fresh node A rehydrates B's signed portable checkpoint and continues the same session. `npm test` passes **172 tests** (1 skipped live Ollama) across protocol, identity, sessions, node-core, placement, trust, checkpoints, transport, CLI, and executor-ollama.

**Next:** M6 attestation, production P2P, and public profiles. `@mesh/attest` ships a local Ed25519+JCS release-manifest primitive (`signManifest` / `verifySignedManifest`); full Sigstore/SLSA integration is M6+.

| Doc | What |
|---|---|
| [docs/GOAL.md](docs/GOAL.md) | One-sentence goal + success criteria |
| [docs/SETUP.md](docs/SETUP.md) | Monorepo bootstrap & current repo state |
| [docs/LIBRARIES.md](docs/LIBRARIES.md) | Phased libs, ports, adopt/defer (Zod, p-*, Nostr, libp2p, …) |
| [CLAUDE.md](CLAUDE.md) | Agent / contributor operating manual |
| [Design spec](docs/superpowers/specs/2026-07-25-llm-mesh-design.md) | Locked architecture & roadmap |
| [M1a plan](docs/superpowers/plans/2026-07-25-m1a-in-process-harness.md) | In-process harness implementation plan (complete) |
| [M1b plan](docs/superpowers/plans/2026-07-26-m1b-http-ping-pong.md) | HTTP PING/PONG POC implementation plan (complete) |
| [M1d plan](docs/superpowers/plans/2026-07-26-m1d-ollama-executor.md) | Ollama executor adapter implementation plan (complete) |
| [M3 plan](docs/superpowers/plans/2026-07-26-m3-static-two-node.md) | Static two-node placement implementation plan (complete) |
| [M4 plan](docs/superpowers/plans/2026-07-26-m4-failover.md) | Kill-node checkpoint failover implementation plan (complete) |
| [M5 plan](docs/superpowers/plans/2026-07-26-m5-trust-policy.md) | Trust profiles & private work placement plan (complete) |
| [Research](docs/research/research-02.md) | Full thesis, TDD backlog, threat model |

## What it is

| Piece | Role |
|---|---|
| Protocol | Identity, handshake, capabilities, execution, streams, checkpoints |
| `mesh-node` | Node daemon CLI — admit, execute, checkpoint |
| `mesh-client` | Client CLI — chat, sessions, inspect |
| `@mesh/sdk` | Thin client library — chat, ping, failover (no CLI) |
| Shared packages | Protocol, domain, identity, sessions, node-core, client-core, testing |
| Pluggable ports | Executor, transport, discovery, identity, session store, policy |

**First path:** fake executor → signed stream → SQLite → Ollama → two-node LAN → kill-and-failover.  
**HTTP/SSE is a middle stop** to prove the protocol; later transport is libp2p/P2P. Goal stays decentralized (no required central service).

## What it is not (yet)

Distributed tensor parallelism · blockchain / tokens · global consensus · trustless confidential inference · required libp2p/Nostr/registry · marketplace · dashboard.

## Design stance

- **No required central service** — static peers + direct links always work  
- **Claims ≠ facts** — self-report, observation, crypto proof, and attestation stay separate  
- **Trust is local** — allow/deny lists win; bundles are advice  
- **Policy before plaintext** — never send prompts until admit passes  
- **KISS at the edge** — HTTP/SSE, SQLite, Ollama; strict at wire and trust boundaries  
- **Harness-first → CLI delight → protocol fortress**

## Intended layout

```text
apps/mesh-node          apps/mesh-client
packages/               protocol · domain · identity · sessions
                        node-core · client-core · testing
adapters/               grow when a second implementation appears
docs/                   goal, setup, research, ADRs, specs
```

Thin packages first. Extract only for a second impl, security boundary, or cycle break.

## Prerequisites

- Node.js ≥ 20.19.3  
- npm (workspaces)  
- Ollama (optional until M1d; tests use a fake executor)

## Quick start

```bash
npm install
npm run build
npm test              # 172 tests (1 skipped live Ollama)
npm run typecheck
```

## Automated demo (recommended)

The easiest way to see the full demo is the included script.  
It runs both milestone phases and cleans up all PIDs on exit.

```bash
./scripts/demo-local-mesh.sh
```

Output is divided into two clearly labelled phases:

```
=== Phase 1: two-node route (M3) ===   # client→A, A routes to B, B executes
=== Phase 2: kill-node failover (M4) == # chat on B, kill B, rehydrate onto C
```

## Manual terminal steps

### Single node

```bash
# Terminal 1 — node with fake executor (default; echoes prompt back)
npm run mesh-node -- start --port 8787

# Terminal 2 — signed PING/PONG
npm run mesh-client -- ping --url http://127.0.0.1:8787
# → PONG!

# Terminal 2 — chat (session-id printed to stderr; reuse with --session-id)
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"
# stderr: sessionId=session_<uuid>
# stdout: hello world

# Terminal 2 — continue the same session
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "next turn" \
  --session-id session_<uuid>
```

### Two-node mesh (M3)

```bash
# Terminal 1 — worker B (executes, owns the session)
npm run mesh-node -- start --port 8788 --data-dir ./.mesh-b

# Terminal 2 — gateway A (routes to B; --peer is repeatable)
npm run mesh-node -- start --port 8787 --data-dir ./.mesh-a --peer http://127.0.0.1:8788

# Terminal 3 — chat via A; B does the work
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello" \
  --session-id my-session
```

### Kill-node failover (M4)

```bash
# Step 1: chat on B with a fixed session-id
npm run mesh-client -- chat --url http://127.0.0.1:8788 --message "hello" \
  --session-id my-session

# Step 2: save B's checkpoint before killing it
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session \
  --out /tmp/checkpoint.json

# Step 3: kill B
# (Ctrl-C the mesh-node process, or: kill <pid>)

# Step 4: start a replacement node C
npm run mesh-node -- start --port 8789 --data-dir ./.mesh-c

# Step 5: failover — rehydrate onto C and continue
npm run mesh-client -- failover \
  --checkpoint /tmp/checkpoint.json \
  --to http://127.0.0.1:8789 \
  --session-id my-session \
  --message "continued after kill"

# OR: fetch+rehydrate+chat in one shot when B is still alive
npm run mesh-client -- failover \
  --from http://127.0.0.1:8788 \
  --to http://127.0.0.1:8789 \
  --session-id my-session \
  --message "continued"
```

### Checkpoint inspection

```bash
# Print checkpoint JSON to stdout
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session

# Save to file
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session --out /tmp/cp.json

# Push a saved checkpoint to a new node
npm run mesh-client -- checkpoint rehydrate \
  --url http://127.0.0.1:8789 --file /tmp/cp.json
```

### Ollama executor

```bash
# Requires Ollama running locally
npm run mesh-node -- start --port 8787 --executor ollama
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello"
```

### Trust profiles (M5)

```bash
# Public peer — never receives private work
npm run mesh-node -- start --port 8787 --data-dir ./.mesh-a \
  --public-peer http://127.0.0.1:8788

npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"
# → hello world  (routed to public peer)

npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "our api key" --private
# → mesh-client: node rejected the request: POLICY_DENY
```

## Kill-node failover (M4)

A session lives in a **signed portable checkpoint**, not in the node that produced it. After each turn the executing node signs `{ sessionId, version, policyDigest, recentMessages, issuerNodeId, issuerPublicKey }` with its Ed25519 identity and serves it at `GET /v1/sessions/:sessionId/checkpoint`. Any other owned node accepts it at `POST /v1/sessions/rehydrate`.

The receiving node re-derives the issuer's node id from the embedded public key and verifies the signature over canonical JSON, so a tampered transcript is refused with `INVALID_SIGNATURE`. If it already holds that session under a different `policyDigest` it refuses with `POLICY_DENY` — **failover never renegotiates policy** — and a checkpoint older than local state is a no-op rather than a rollback.

The narrative, end to end ([`tests/e2e/m4-gate.test.ts`](tests/e2e/m4-gate.test.ts)):

1. Client chats `hello world` on node **B**, which executes, persists, and signs checkpoint v1.
2. Client pulls the checkpoint (`fetchCheckpoint`) and keeps it in its journal next to the last acked sequence.
3. **B dies.** Further chats to B fail.
4. Client starts/dials node **A** with an empty data dir and posts the checkpoint (`rehydrate`).
5. Client chats `next turn` on A with the same `sessionId`. A answers, persists v2, and signs its own checkpoint.
6. A's session reads `hello world` → `next turn` — every acknowledged turn appears exactly once and `policyDigest` is byte-identical to B's.

Not yet: automatic discovery of the replacement peer, sticky placement, and real KV-cache migration. Replay memory (consumed messages) travels with the checkpoint via `recentMessages`; the client does not need to re-send already-acknowledged turns.

## Private work placement (M5)

Two knobs decide where a prompt may run, and both are evaluated **before any prompt bytes leave the admitting node**:

| Knob | Where | Values |
|---|---|---|
| `trustProfile` | per peer, on the node — `--peer` (owned) or `--public-peer` | `owned` (default) · `public` |
| `sensitivity` | per prompt, in the signed `DataPolicy` — `mesh-client chat --private` | `normal` (default) · `private` |

Placement ([`packages/node-core/src/placement.ts`](packages/node-core/src/placement.ts)) resolves them in one pass: `localOnly` work always executes on the admitting node; private work only considers owned peers; normal work considers every peer. When peers are configured but none are eligible, the node answers `POLICY_DENY` and never dials — **it does not fall back to local execution**, because silently ignoring the operator's routing intent is the wrong kind of surprise. With no peers at all, private work simply runs locally.

`sensitivity` is part of the signed policy, so it is covered by `policyDigest` and cannot be stripped in flight; a node verifies both the signature and the digest over the envelope exactly as it arrived, and only then applies the parsed defaults. A node may also pin `allowedCheckpointIssuers`, refusing to rehydrate a session from any node id outside that list even when the checkpoint signature verifies.

Evidence, end to end ([`tests/e2e/m5-gate.test.ts`](tests/e2e/m5-gate.test.ts)): a gateway whose only peer is public denies a private chat and neither node persists the session; the same gateway with an owned peer forwards it; and a public peer still receives normal work.

Not yet: secret scanning of prompt content, a full policy engine, trust bundles, and org allowlists beyond the checkpoint issuer list.

## Roadmap (short)

| Band | Exit |
|---|---|
| **M1** ✓ | Signed one-node stream + SQLite + Ollama executor |
| **M3** ✓ | Static two-node — client→A, execute on B (mDNS deferred) |
| **M4** ✓ | Kill execution node; session continues from a signed checkpoint |
| **M5** ✓ | Real trust/policy — private work stays off public nodes |
| **M6+** | Attestation, production P2P, public profiles |

Audience ramp: **personal owned LAN → org allowlist → public later**.

## Contributing / agents

Read [CLAUDE.md](CLAUDE.md) before changing code. Foundational choices need an ADR under `docs/adr/`. Prefer value-added tests (behavior, security, protocol, failover) over coverage theater. Core packages must not import adapters.

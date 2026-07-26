# LLM Mesh

Local-first, zero-trust **decentralized AI compute mesh**: discover owned nodes, admit work under local policy, route inference, stream results, and recover sessions — **with no required central service**.

> **North star:** Start a streamed chat on one owned node. Kill that node. Another owned peer rehydrates a signed portable checkpoint and continues the same session — no duplicated acknowledged tokens, policy unchanged.

## Status

**Milestone 3 complete — static two-node placement.** A gateway node started with `--peer <url>` admits work locally and forwards it to a worker node, which executes and owns the session; `npm test` passes **102 tests** (1 skipped live Ollama) across protocol, identity, sessions, node-core, placement, transport, CLI, and executor-ollama.

**Next:** M4 kill-and-failover — kill the executing node, continue the session.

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
| [Research](docs/research/research-02.md) | Full thesis, TDD backlog, threat model |

## What it is

| Piece | Role |
|---|---|
| Protocol | Identity, handshake, capabilities, execution, streams, checkpoints |
| `mesh-node` | Node daemon CLI — admit, execute, checkpoint |
| `mesh-client` | Client CLI — chat, sessions, inspect |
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

## Commands

```bash
npm install
npm run typecheck
npm test              # 102 tests (1 skipped live Ollama)
npm run build

# Terminal 1 — start node with fake executor (default)
npm run mesh-node -- start --port 8787

# Terminal 2 — signed PING/PONG
npm run mesh-client -- ping --url http://127.0.0.1:8787
# → PONG!

# Terminal 2 — chat with fake executor (echoes words back)
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"
# → hello world

# Terminal 1 — start node with Ollama executor (requires Ollama running)
npm run mesh-node -- start --port 8787 --executor ollama

# Terminal 2 — chat with real local model
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello"

# Two-node mesh (M3): B executes, A only routes
# Terminal 1 — worker B
npm run mesh-node -- start --port 8788 --data-dir ./.mesh-b

# Terminal 2 — gateway A, forwarding to B (--peer is repeatable; first peer wins)
npm run mesh-node -- start --port 8787 --data-dir ./.mesh-a --peer http://127.0.0.1:8788

# Terminal 3 — client talks to A, B does the work and owns the session
npm run mesh-client -- ping --url http://127.0.0.1:8787
# → PONG!

# M1c+ (not yet wired)
npm run mesh-node -- doctor
```

## Roadmap (short)

| Band | Exit |
|---|---|
| **M1** ✓ | Signed one-node stream + SQLite + Ollama executor |
| **M3** ✓ | Static two-node — client→A, execute on B (mDNS deferred) |
| **M4** | Kill execution node; session continues |
| **M5** | Real trust/policy — private work stays off public nodes |
| **M6+** | Attestation, production P2P, public profiles |

Audience ramp: **personal owned LAN → org allowlist → public later**.

## Contributing / agents

Read [CLAUDE.md](CLAUDE.md) before changing code. Foundational choices need an ADR under `docs/adr/`. Prefer value-added tests (behavior, security, protocol, failover) over coverage theater. Core packages must not import adapters.

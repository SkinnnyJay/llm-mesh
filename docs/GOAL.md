# Goal

## One sentence

Build a **local-first, zero-trust, decentralized AI compute mesh**: a protocol and TypeScript runtime for discovering nodes, admitting work under local policy, routing inference, streaming results, and portably recovering sessions — **without any required central service**.

## What “done” looks like for the first real demo

A client starts a streamed conversation on one owned model node. That node disappears. Another owned peer rehydrates a signed portable checkpoint and continues the same session. The client keeps one session handle, gets no duplicated acknowledged output, and **policy is not weakened** during failover.

That demo proves: protocol separation, node identity, discovery, decentralized placement, session portability, executor abstraction, failure recovery, and a credible path from LAN to wider deployment.

## What this is

| Deliverable | Role |
|---|---|
| Protocol | Identity, handshake, capabilities, execution, streams, checkpoints, trust evidence |
| `mesh-node` | Node daemon CLI — admit, place, execute, checkpoint |
| `mesh-client` | Client CLI — chat, sessions, inspect (shared libs underneath; SDK later if needed) |
| Pluggable adapters | Discovery, transport, identity, policy, sessions, attestation, executors |
| Local placement | Every node runs the same placement library — not a central scheduler |
| Test harness + evals | One-node, two-node, dropped-node; architecture and security merge gates |

## What this is not (yet)

- Distributed tensor / pipeline parallelism  
- Blockchain, native token, or global consensus  
- Trustless confidential inference on arbitrary hardware  
- Universal reputation score or global billing  
- Production-grade KV-cache migration  
- Required Nostr / libp2p / hosted registry  
- Production graphical dashboard (read-only `mesh-inspector` and ENV-gated `devtools/mesh-lab` exist; neither is a required central UI)  

## Architectural invariant

> **No required central service.**

Relays, registries, trust bundles, and bootstrap helpers may exist. None may be mandatory. Static peers + direct node-to-node must always work.

## Initial technical slice

```text
mesh-client  ──HTTP/SSE──►  mesh-node  ──Executor──►  Fake → Ollama
                               │
                     SQLite SessionStore + Ed25519 identity
```

Delivery: harness-first → CLI delight → protocol fortress.  
Then: two nodes, static + mDNS, local placement, sticky session, kill-and-failover E2E.

See `docs/superpowers/specs/2026-07-25-llm-mesh-design.md` and phased libs in `docs/LIBRARIES.md`.

## Success criteria (near-term)

1. **M1b** — Signed one-node stream + SQLite sessions (fake executor).  
2. **M1d** — Same path on Ollama.  
3. **M3** — Client hits Node A; eligible Node B executes.  
4. **M4** — Kill execution node; conversation continues via rehydration.  
5. **M5** — Private / secret work never reaches a public node by default.

## Design stance

Local-first · zero-trust · protocol-driven · adapter-based · test-first · intentionally narrow at the start · KISS at the edge · strictness at trust and wire boundaries.

**HTTP/SSE is a milestone, not the product.** It proves the protocol on the way to multi-node LAN and later libp2p/P2P. The goal stays fully decentralized: no required central service.

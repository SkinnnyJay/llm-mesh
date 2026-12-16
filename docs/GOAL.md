# Goal

## One sentence

Build a **local-first, zero-trust, decentralized AI compute mesh**: a protocol and TypeScript runtime for discovering nodes, admitting work under local policy, routing inference, streaming results, and portably recovering sessions, **without any required central service**.

## The demo it is built around

A client starts a streamed conversation on one owned model node. That node disappears. Another owned peer rehydrates a signed portable checkpoint and continues the same session. The client keeps one session handle, gets no duplicated acknowledged output, and **policy is not weakened** during failover.

That demo exercises protocol separation, node identity, discovery, decentralized placement, session portability, executor abstraction and failure recovery.

## What this is

| Deliverable | Role |
|---|---|
| Protocol | Identity, handshake, capabilities, execution, streams, checkpoints, trust evidence |
| `mesh-node` | Node daemon CLI: admit, place, execute, checkpoint |
| `mesh-client` | Client CLI: chat, sessions, inspect (built on shared libraries and an SDK) |
| Pluggable adapters | Discovery, transport, identity, sessions, attestation, executors |
| Local placement | Every node runs the same placement library, not a central scheduler |
| Test harness and evals | One-node, two-node, dropped-node; architecture and security merge gates |

## What this is not (yet)

- Distributed tensor or pipeline parallelism
- Blockchain, native token, or global consensus
- Trustless confidential inference on arbitrary hardware
- Universal reputation score or global billing
- Production-grade KV-cache migration
- Required Nostr, libp2p or hosted registry
- Production graphical dashboard (the read-only `mesh-inspector` and the opt-in `devtools/mesh-lab` exist; neither is a required central UI)

## Architectural invariant

> **No required central service.**

Relays, registries, trust bundles and bootstrap helpers may exist. None may be mandatory. Static peers and direct node-to-node links must always work.

# Architecture

```text
mesh-client ──signed envelope──► mesh-node ──► Executor (fake · Ollama · CLI agent)
                                    │
                                    ├── admission: expiry → replay → signature → policy
                                    ├── placement: local, or forward to an eligible peer
                                    └── sessions: SQLite + signed portable checkpoints
```

A request is a signed envelope. Every node runs the same admission and placement
logic locally. There is no scheduler, and nodes are allowed to disagree:
correctness comes from admission and retry rather than from consensus. Static
peers and a direct link always work; every registry, relay, and discovery
mechanism is optional.

Two ideas carry most of the design:

- **Trust is local.** Allow and deny lists live on each node. Relays, registries,
  and trust bundles are advice; the node in front of the work decides.
- **Privacy is a placement constraint.** Transport encryption does not hide a
  prompt from whoever runs it, so private work is never sent to a public node.

Two more shape the protocol: claims are never treated as facts, and no prompt
leaves a node before policy has admitted the destination. All invariants are
listed in [the agent guide](../AGENTS.md#non-negotiable-invariants).

## Security controls

Nodes are identified by an Ed25519 key and the node id is derived from it.
Envelopes are signed over RFC 8785
canonical JSON and checked for expiry, replay, and policy-digest agreement
before anything executes. The one shared secret is the optional checkpoint
token, which guards session export.

Grants and checkpoint push proofs are off by default; turning either on is the
operator's decision.

| Control | What it decides |
|---|---|
| [Capability grants](adr/0014-fleet-capability-grants.md) | Which principals may spend this node, and which executors they may reach |
| Per-sender caps | How much of a node one principal may occupy at once (8) and how fast (120/min); `0` disables either |
| [Checkpoint push proof](adr/0017-checkpoint-push-proof.md) | Who may hand this node session state, proving they hold the key their grant names |

`mesh-node doctor` reports which of them a node has enabled. Known limitations
are listed in [SECURITY.md](../SECURITY.md).

## HTTP API

| Route | Purpose |
|---|---|
| `GET /health` | Liveness and node id |
| `POST /v1/execute` | Run a signed envelope; answers with a server-sent event stream |
| `GET /v1/capabilities` | What the node says it runs |
| `GET /v1/stats` | Uptime, session and peer counts |
| `GET /v1/profile` | Signed public profile |
| `GET /v1/attestation`, `POST /v1/attestation` | Software evidence, unchallenged or bound to a challenge |
| `GET /v1/sessions/:sessionId/checkpoint` | Export a signed checkpoint |
| `POST /v1/sessions/rehydrate` | Install a checkpoint |

The libp2p transport carries the same operations on `/mesh/1/execute`,
`/mesh/1/capabilities`, `/mesh/1/checkpoint/get` and
`/mesh/1/checkpoint/rehydrate`. Wire shapes are defined in
[`packages/protocol`](../packages/protocol/src), with fixtures under its
`tests/goldens/`. To add an adapter, see [Extending](EXTENDING.md).

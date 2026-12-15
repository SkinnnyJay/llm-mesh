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

Nodes are identified by an Ed25519 key and the node id is derived from it, so
there are no bearer tokens between nodes. Envelopes are signed over RFC 8785
canonical JSON and checked for expiry, replay, and policy-digest agreement
before anything executes.

Grants and checkpoint push proofs are off by default; turning either on is the
operator's decision.

| Control | What it decides |
|---|---|
| [Capability grants](adr/0014-fleet-capability-grants.md) | Which principals may spend this node, and which executors they may reach |
| Per-sender caps | How much of a node one principal may occupy at once (8) and how fast (120/min); `0` disables either |
| [Checkpoint push proof](adr/0017-checkpoint-push-proof.md) | Who may hand this node session state, proving they hold the key their grant names |

`mesh-node doctor` reports which of them a node has enabled. Known limitations
are listed in [SECURITY.md](../SECURITY.md).

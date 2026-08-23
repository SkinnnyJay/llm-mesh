# LLM Mesh

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2020.19.3-brightgreen.svg)](package.json)
[![Status](https://img.shields.io/badge/status-proof%20of%20concept-orange.svg)](docs/STATUS.md)

Run AI inference across machines you own, and keep the conversation alive when
one of them dies.

You have a desktop with a GPU and a laptop you actually work from. You want to
chat from the laptop, have the desktop do the work, and keep talking when the
desktop sleeps, reboots, or falls off the wifi — without renting a server or
handing your prompts to anyone.

That is what this does. Nodes find each other, decide locally what work they
will accept, stream results back, and hand a live session to another machine
when one goes away. **No part of it requires a central service:** static peers
and a direct link always work, and every registry, relay, and discovery
mechanism is optional.

> **The demo it was built for:** start a streamed chat on one node, kill that
> node, and watch another pick the same conversation up from a signed portable
> checkpoint — with no duplicated output and no weakening of policy.

A proof of concept, not a product — [what that means](docs/GOAL.md#what-this-is-not-yet).

## Install

```bash
git clone https://github.com/SkinnnyJay/llm-mesh.git
cd llm-mesh
npm ci
npm run build
```

## Quick start

Two terminals. The default executor echoes your prompt, so nothing else is
needed to see the whole path work:

```bash
# terminal 1 — a node
npm run mesh-node -- start --port 8787
# listening http://127.0.0.1:8787

# terminal 2 — a signed request
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello mesh"
# sessionId=session_9f2c…    (stderr — reuse it with --session-id)
# hello mesh                 (stdout — the fake executor echoes)
```

For a real model, point it at [Ollama](https://ollama.com):

```bash
npm run mesh-node -- start --port 8787 --executor ollama --model llama3.2:3b
```

To watch the failover the project exists for, one script does the whole thing —
two nodes, a kill, and a continued session:

```bash
./scripts/demo-local-mesh.sh
```

[**Full walkthrough →**](docs/WALKTHROUGH.md) covers sessions, checkpoints,
two-node routing, trust profiles, capability grants, public profiles, and P2P.

## How it works

```text
mesh-client ──signed envelope──► mesh-node ──► Executor (fake · Ollama · CLI agent)
                                    │
                                    ├── admission: expiry → replay → signature → policy
                                    ├── placement: local, or forward to an eligible peer
                                    └── sessions: SQLite + signed portable checkpoints
```

A request is a signed envelope. Every node runs the same admission and placement
logic locally — there is no scheduler, and nodes are allowed to disagree.
Correctness comes from admission and retry rather than from consensus.

Two ideas carry most of the design:

- **Trust is local.** Allow and deny lists live on each node. Relays, registries,
  and trust bundles are advice — the node in front of the work decides.
- **Privacy is a placement constraint.** Transport encryption does not hide a
  prompt from whoever runs it, so private work simply never goes to a machine
  you do not own.

Two more shape the protocol itself — claims are never treated as facts, and no
prompt leaves a node before policy has admitted the destination. Both are spelled
out in [the agent guide](AGENTS.md#non-negotiable-invariants), which is the
closest thing to a design rationale.

## Security

Nodes are identified by an Ed25519 key, and a node id is derived from it — there
are no bearer tokens between nodes. Envelopes are signed over RFC 8785
canonical JSON and checked for expiry, replay, and policy-digest agreement
before anything executes.

Three further controls decide who may use a node and how much of it. Grants and
push proofs are **off by default**, so a node upgrading into this release admits
exactly what it did before; turning either on is an operator's decision:

| Control | What it decides |
|---|---|
| [Capability grants](docs/adr/0014-fleet-capability-grants.md) | Which principals may spend this node, and which executors they may reach |
| Per-sender caps | How much of a node one principal may occupy at once (8) and how fast it may spend it (120/min); `0` disables either |
| [Checkpoint push proof](docs/adr/0017-checkpoint-push-proof.md) | Who may hand this node session state, proving they hold the key their grant names |

`mesh-node doctor` reports which of them a node has enabled. Known limitations
are listed in [SECURITY.md](SECURITY.md), including what is deliberately not
built and why.

## Documentation

| | |
|---|---|
| [Walkthrough](docs/WALKTHROUGH.md) | Every capability, from a terminal |
| [Goal](docs/GOAL.md) | What this is, and what it is not |
| [Roadmap](docs/ROADMAP.md) | Built, next, and deliberately refused |
| [Architecture decisions](docs/adr/) | Why each choice was made, and what was rejected |
| [Setup](docs/SETUP.md) | Repository layout and workspace conventions |
| [Dependencies](docs/LIBRARIES.md) | Every dependency, with the reason it is allowed |
| [Status](docs/STATUS.md) | Milestones and current test evidence |

## Contributing

Issues and pull requests are welcome — [CONTRIBUTING.md](CONTRIBUTING.md) covers
the workspace layout, how to run the gates, and the invariants a change is
expected to hold.

One thing worth knowing before you look for a green tick: `npm run verify` is the
gate, and it is the only one. CI is configured but does not run on this
repository, so there is no tick to read either way.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE).

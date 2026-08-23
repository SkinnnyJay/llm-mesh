# LLM Mesh

Run AI inference across machines you own, and keep the conversation alive when
one of them dies.

A node-to-node protocol and TypeScript runtime for discovering peers, admitting
work under local policy, routing inference, streaming results, and moving a
live session between machines — **with no required central service**. Static
peers and a direct link always work; every registry, relay, and discovery
mechanism is optional.

> **The demo it was built for:** start a streamed chat on one node, kill that
> node, and watch another pick the same conversation up from a signed portable
> checkpoint — with no duplicated output and no weakening of policy.

Apache-2.0 · Node.js ≥ 20.19.3 · a proof of concept, not a product ([what that
means](docs/GOAL.md#what-this-is-not-yet))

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

# terminal 2 — a signed request
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello mesh"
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

Four ideas do most of the work:

- **Claims are not facts.** What a node says about itself, what a peer observed,
  what a signature proves, and what hardware attests are kept separate and never
  collapsed into one `trusted` flag.
- **Trust is local.** Allow and deny lists are per node. Bundles and relays are
  advice; local policy decides.
- **Policy before plaintext.** No prompt leaves a node until policy has admitted
  the destination.
- **Privacy is a placement constraint.** Transport encryption does not hide a
  prompt from whoever executes it, so private work simply does not go to nodes
  you do not own.

## Security

Nodes are identified by an Ed25519 key, and a node id is derived from it — there
are no bearer tokens between nodes. Envelopes are signed over RFC 8785
canonical JSON and checked for expiry, replay, and policy-digest agreement
before anything executes.

Three controls are **off by default** and each has to be turned on deliberately:

| Control | What it decides |
|---|---|
| [Capability grants](docs/adr/0014-fleet-capability-grants.md) | Which principals may spend this node, and which executors they may reach |
| Per-sender concurrency cap | How much of a node one principal may occupy |
| [Checkpoint push proof](docs/adr/0017-checkpoint-push-proof.md) | Who may hand this node session state |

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

Read [CONTRIBUTING.md](CONTRIBUTING.md). The short version: `npm run verify` is
the gate, and it is the only one — CI is configured but does not run, so a green
tick is not available and a red one is not a code failure.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE).

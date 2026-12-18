# LLM Mesh

<p align="center">
  <a href="https://skinnnyjay.github.io/llm-mesh/"><img src="docs/assets/banner.png" alt="LLM Mesh: a signed request reaches node-b while node-a goes offline and node-b continues the stream" width="720"></a>
</p>

[![Test](https://github.com/SkinnnyJay/llm-mesh/actions/workflows/test.yml/badge.svg)](https://github.com/SkinnnyJay/llm-mesh/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Run AI inference across machines you own, and keep the conversation going when one of them dies.

A proof of concept, not a product ([what that means](docs/LIMITATIONS.md#what-this-is-not-yet)).

## What it is

- A protocol and TypeScript runtime: `mesh-node` serves requests, `mesh-client` sends them.
- No required central service. Static peers and direct links always work; discovery and relays are optional.
- Signed requests, admitted by local policy on each node; private work stays off public nodes.
- Sessions move to another node through signed checkpoints when one disappears.
- Executors: a fake echo (default), [Ollama](https://ollama.com), or a CLI coding agent.

## Setup

Needs Node.js 22.12.0 or later, npm, and git. Ollama is optional.

```bash
git clone https://github.com/SkinnnyJay/llm-mesh.git
cd llm-mesh
npm ci
npm run build
```

## Commands

| Command | Does |
|---|---|
| `npm run mesh-node -- start --port 8787` | Start a node |
| `npm run mesh-node -- doctor --data-dir ./.mesh-data` | Readiness report |
| `npm run mesh-client -- ping --url http://127.0.0.1:8787` | Signed ping |
| `npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hi"` | Chat with a node |
| `./scripts/demo-local-mesh.sh` | Failover demo: two nodes, a kill, a continued session |
| `npm test` | Full test suite |
| `npm run lint` | Build, typecheck, Biome, string and shell checks |
| `npm run verify` | Full gate: clean install, build, typecheck, test, attestation smoke test |

## Example

The default executor echoes your prompt, so nothing else is needed to see the whole path work.

```bash
# terminal 1
npm run mesh-node -- start --port 8787
# listening http://127.0.0.1:8787

# terminal 2
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello mesh"
# sessionId=session_...   (stderr; reuse it with --session-id)
# hello mesh              (stdout)
```

For a real model, start the node with `--executor ollama --model llama3.2:3b`.

## Links

| | |
|---|---|
| [Walkthrough](docs/WALKTHROUGH.md) | Sessions, failover, two-node routing, grants, public profiles, P2P |
| [Architecture](docs/ARCHITECTURE.md) | How a request flows and what guards it |
| [Configuration](docs/CONFIGURATION.md) | YAML files, `MESH_*` variables, precedence |
| [Extending](docs/EXTENDING.md) | Adding an executor or other adapter |
| [Setup details](docs/SETUP.md) | Repository layout and workspace conventions |
| [Limitations](docs/LIMITATIONS.md) | What this is not, what is unproven, and what is refused |
| [Decisions](docs/adr/README.md) | Why each choice was made |
| [Dependencies](docs/LIBRARIES.md) | What is allowed in, and why |
| [Contributing](CONTRIBUTING.md) | How to make a change |
| [Security](SECURITY.md) | Reporting and known limitations |
| [License](LICENSE) | Apache-2.0, see [NOTICE](NOTICE) |

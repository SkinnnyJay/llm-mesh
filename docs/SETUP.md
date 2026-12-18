# Setup

Prerequisites, repository layout, and workspace conventions. `npm test` runs 1,491 tests. The ones that need something live are skipped: Ollama, multicast, a Nostr relay, Docker multi-host, a NAT, or a CLI agent.

## Prerequisites

| Tool | Purpose |
|---|---|
| Node.js ≥ 22.12.0 | Runtime (Web Crypto Ed25519 stable) |
| npm | Workspace package manager (`package.json` `workspaces`) |
| Ollama | Local model executor (optional; the default executor is a fake echo) |
| Git | Source control |

Optional: Docker for the multi-host proof, and Cosign to verify a signed release artifact.

## Workspace layout

```text
llm-mesh/
├── apps/
│   ├── mesh-node/      # node binary
│   ├── mesh-client/    # client binary
│   └── mesh-inspector/ # read-only UI proxy
├── packages/           # protocol, domain, identity, sessions, node-core,
│                       # client-core, testing, logging, observability, attest, sdk
├── adapters/           # transport-http, transport-libp2p, session-sqlite,
│                       # discovery-mdns, discovery-nostr, executor-ollama,
│                       # executor-cli-agent
├── devtools/           # mesh-lab
├── tests/              # repo gates, e2e, evals
├── scripts/            # gates, demos, proofs; see scripts/README.md
├── docker/             # multi-host proof topology
├── docs/               # guides and adr/
├── biome/              # Biome plugin that bans useEffect (ADR 0023)
├── .github/            # workflows, issue and pull request templates
├── .githooks/          # opt-in pre-commit gate
├── .env.example        # documented MESH_* defaults; copy to .env
├── biome.json
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE             # Apache-2.0 (copyright line in NOTICE)
├── package.json        # workspaces: apps/*, packages/*, adapters/*, devtools/*
├── package-lock.json
├── tsconfig.base.json
└── vitest.config.ts
```

## Package dependency rule

```text
apps/mesh-node · apps/mesh-client
        ↓
node-core · client-core
        ↓
sessions · identity
        ↓
protocol · domain
```

Adapters (`transport-http`, `executor-ollama`, `session-sqlite`, …) register at app bootstrap. Core packages must not import adapters. Dependency choices are in [LIBRARIES.md](LIBRARIES.md).

## Package extraction rule

Create a package only when at least one is true:

1. It is a stable interface with multiple implementations.
2. It must run in multiple environments.
3. It is a distinct security boundary.
4. It has an independent contract test suite.
5. It prevents a dependency cycle.
6. It is reusable today, not hypothetically.

There is no `utils` package, and there should not be one.

## Developer commands

```bash
npm ci
npm run build
npm run typecheck
npm test              # 1,491 tests
npm run test:unit     # no e2e, no evals
npm run verify        # clean, install, build, typecheck, test, attest smoke test

./scripts/demo-local-mesh.sh
npm run mesh-node -- doctor --data-dir ./.mesh-data
```

`MESH_*` variables in a `.env` file supply the defaults for both CLIs; see
[`.env.example`](../.env.example) and [Configuration](CONFIGURATION.md). Real
environment variables win over the file, and flags win over both.

## Security defaults

- The default configuration is strict: no anonymous public code execution.
- Development overrides need an explicit flag.
- Do not commit key material, `.env` secrets, or session stores that hold real prompts.
- Use temporary identities and data directories for local `mesh-node` and `mesh-client` runs.

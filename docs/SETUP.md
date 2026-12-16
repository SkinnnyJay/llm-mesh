# Setup

Prerequisites, repository layout, and workspace conventions. `npm test` runs 1,488 tests and skips the ones that need something live: Ollama, multicast, a Nostr relay, Docker multi-host, a NAT, or an env-gated cli-agent.

## Prerequisites

| Tool | Purpose |
|---|---|
| Node.js ≥ 20.19.3 | Runtime (Web Crypto Ed25519 stable) |
| npm | Workspace package manager (`package.json` `workspaces`) |
| Ollama | Initial local executor (optional for fake-executor tests) |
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
├── .env.example        # documented MESH_* defaults; copy to .env
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE             # Apache-2.0 (copyright line in NOTICE)
├── package.json            # workspaces: ["apps/*", "packages/*", "adapters/*"]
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
sessions · identity · (policy/placement when extracted)
        ↓
protocol · domain
```

Adapters (`transport-http`, `executor-ollama`, `session-sqlite`, …) register at app bootstrap. **Core packages must not import adapters.** Dependency choices: `docs/LIBRARIES.md`.

## Package extraction rule

Create a package only when at least one is true:

1. Stable interface with multiple implementations  
2. Must run in multiple environments  
3. Distinct security boundary  
4. Independent contract test suite  
5. Prevents a dependency cycle  
6. Independently reusable **now** (not hypothetically)

Do not invent a junk-drawer `utils` package.

## Developer commands

```bash
npm ci
npm run build
npm run typecheck
npm test              # 1,488 tests
npm run test:unit     # no e2e, no evals
npm run verify        # clean, install, build, typecheck, test, attest smoke test

./scripts/demo-local-mesh.sh
npm run mesh-node -- doctor --data-dir ./.mesh-data
```

`MESH_*` variables in a `.env` file supply the defaults for both CLIs; see
[`.env.example`](../.env.example) and [Configuration](CONFIGURATION.md). Real
environment variables win over the file, and flags win over both.

## Security defaults for setup

- Default config is strict (no public anonymous code execution).  
- Development overrides require an explicit flag.  
- Never commit key material, `.env` secrets, or session stores with real prompts.  
- Prefer temporary identities and temp dirs for local `mesh-node` / `mesh-client` runs.

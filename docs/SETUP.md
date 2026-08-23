# Setup

Prerequisites and repo bootstrap. **M5–M7 slice + YAML + deferred overrides on `main`:** npm workspaces, apps, adapters, HTTP/TLS/libp2p transports, mDNS + Nostr discovery, SQLite sessions, Ollama + cli-agent executors, signed envelopes, portable checkpoints, trust-profile placement, software attestation (incl. challenge–response), public profiles, apps-owned YAML, content-free OTel, and a read-only inspector are wired; `npm test` passes 1,245 tests (28 skipped: live Ollama, live multicast, live Nostr, Docker multi-host, NAT live, and env-gated live cli-agent).

## Prerequisites

| Tool | Purpose |
|---|---|
| Node.js ≥ 20.19.3 | Runtime (Web Crypto Ed25519 stable) |
| npm | Workspace package manager (`package.json` `workspaces`) |
| Ollama | Initial local executor (optional for fake-executor tests) |
| Git | Source control |

Optional later: Docker / testcontainers, Toxiproxy, Cosign, gitleaks.

## Intended workspace layout

```text
llm-mesh/
├── apps/
│   ├── mesh-node/      # node binary
│   └── mesh-client/    # client binary
├── packages/           # protocol, domain, identity, sessions, node-core,
│                       # client-core, testing, logging, attest, sdk
├── adapters/           # transport-http, transport-libp2p, session-sqlite,
│                       # discovery-mdns, discovery-nostr, executor-ollama
├── tests/              # contract, integration, e2e, security, evals
├── scripts/            # demo-local-mesh.sh, release manifest verification
├── docs/               # GOAL, SETUP, LIBRARIES, adr, specs, plans,
│                       # backlog, research
├── .env.example        # documented MESH_* defaults; copy to .env
├── CLAUDE.md            -> docs/AGENTS.md (symlink)
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE             # Apache-2.0 (copyright line in NOTICE)
├── package.json            # workspaces: ["apps/*", "packages/*", "adapters/*"]
├── package-lock.json
├── tsconfig.base.json
└── vitest.config.ts
```

Approved design: `docs/specs/2026-07-25-llm-mesh-design.md`.  
M1a plan: `docs/plans/2026-07-25-m1a-in-process-harness.md`.  
M1b plan: `docs/plans/2026-07-26-m1b-http-ping-pong.md`.  
M1d plan: `docs/plans/2026-07-26-m1d-ollama-executor.md`.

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

Adapters (`transport-http`, `executor-ollama`, `session-sqlite`, …) register at app bootstrap. **Core packages must not import adapters.** Lib choices and ports: `docs/LIBRARIES.md`.

## Package extraction rule

Create a package only when at least one is true:

1. Stable interface with multiple implementations  
2. Must run in multiple environments  
3. Distinct security boundary  
4. Independent contract test suite  
5. Prevents a dependency cycle  
6. Independently reusable **now** (not hypothetically)

Do not invent a junk-drawer `utils` package.

## Bootstrap sequence (when implementing M1)

1. Initialize npm workspaces + TypeScript project references.  
2. Thin packages: `protocol`, `domain`, `identity`, `sessions`, `node-core`, `client-core`, `testing`.  
3. Harness first in `@mesh/testing` (temp dirs, fake clock, fake executor, memory sessions, contract suites).  
4. M1a: in-process client↔node (no `adapters/` tree required yet).  
5. M1b: apps `mesh-node` / `mesh-client`, `adapters/transport-http`, `adapters/session-sqlite`, signed+replay.  
6. M1c: CLI delight; M1d: `adapters/executor-ollama`.  
7. One-node E2E green before any two-node work.

## Local developer commands

```bash
npm install
npm run typecheck
npm test              # 1,245 tests (28 skipped: live Ollama/mDNS/Nostr/cli-agent, Docker multi-host, NAT)
npm run verify        # clean-room: clean → ci → build → typecheck → test → CLI smoke
npm run build         # topo via scripts/build.sh; MESH_LAB_BUILD=1 also runs lab:build

# the whole story in one command: two-node route, kill-node failover,
# three-node gateway hand-over, and the markdown audit logs
./scripts/demo-local-mesh.sh

# start node (fake executor, default), then test from another terminal
npm run mesh-node -- start --port 8787
npm run mesh-client -- ping --url http://127.0.0.1:8787
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"

# start node with Ollama executor (requires Ollama running locally)
npm run mesh-node -- start --port 8787 --executor ollama
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello"

# readiness report; exits non-zero if a check fails
npm run mesh-node -- doctor --data-dir ./.mesh-data
```

`MESH_*` variables in a `.env` file supply the defaults for both CLIs; see
[`.env.example`](../.env.example) and the README's environment table. Real
environment variables win over the file, and flags win over both.

## Current repo state

**M5 complete; M6a/c + M7 slice + YAML + deferred overrides shipped** — see the README roadmap for what is proven vs still open (home NAT, public DHT adversaries, hardware attestation).

- **Apps:** `mesh-node` (`start`, `discover`, `doctor`, `stats`, `inspector`), `mesh-client` (`ping`, `chat`, `profile`, `checkpoint get|rehydrate`, `failover`), `mesh-inspector` (read-only UI proxy), `devtools/mesh-lab` (opt-in interactive ring; `MESH_LAB=1`; not in default `build:topo`)  
- **Adapters:** `transport-http`, `transport-libp2p`, `session-sqlite`, `discovery-mdns`, `discovery-nostr`, `executor-ollama`, `executor-cli-agent`  
- **Packages:** `protocol`, `domain`, `identity`, `sessions`, `node-core`, `client-core`, `testing`, `logging`, `observability`, `attest`, `sdk`  
- **Harness:** `@mesh/testing` fake executor + in-process transport + transport/executor contract suites; SQLite for app bootstrap  
- **Tests:** Vitest projects `default` (unit/integration), `e2e`, `evals` — `npm test` runs all; `npm run test:unit` is `--project default` only  
- **Root scripts:** `build`, `typecheck`, `test`, `test:unit`/`e2e`/`contract`/`integration`/`security`, `test:evals`, `lint` (= typecheck), `verify`, `mesh-node`, `mesh-client`, `mesh-inspector`, `lab` / `lab:build`  
- **CI:** `.github/workflows/test.yml` + `attest.yml` + `release-attest.yml` — **auto-runs disabled** (2026-07-28) while GitHub Actions billing/spending limit blocks job starts; use `npm run verify` locally. Manual: Actions → workflow → Run workflow.  
- **Next:** hardware attestation backends; home-router NAT proof (`MESH_NAT_LIVE`); see `TODOS.md`  
- **Docs:** goal (`docs/GOAL.md`), roadmap (`docs/ROADMAP.md`), libraries (`docs/LIBRARIES.md`), agent guide (`docs/AGENTS.md`), historical notes (`docs/archive/`)

## Security defaults for setup

- Default config is strict (no public anonymous code execution).  
- Development overrides require an explicit flag.  
- Never commit key material, `.env` secrets, or session stores with real prompts.  
- Prefer temporary identities and temp dirs for local `mesh-node` / `mesh-client` runs.

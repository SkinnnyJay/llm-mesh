# Setup

Prerequisites and repo bootstrap. **M1d complete:** npm workspaces, apps, adapters, HTTP/SSE transport, SQLite sessions, Ollama executor, and signed PING/PONG are wired; `npm test` passes 86 tests (1 skipped live Ollama).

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
├── packages/           # thin start: protocol, domain, identity, sessions,
│                       # node-core, client-core, testing
├── adapters/           # grow with second impls (executor-ollama, …)
├── tests/              # contract, integration, e2e, security, evals
├── docs/               # GOAL, SETUP, research, adr, superpowers/specs
├── CLAUDE.md
├── package.json            # workspaces: ["apps/*", "packages/*", "adapters/*"]
├── package-lock.json
├── tsconfig.base.json
└── vitest.config.ts
```

Approved design: `docs/superpowers/specs/2026-07-25-llm-mesh-design.md`.  
M1a plan: `docs/superpowers/plans/2026-07-25-m1a-in-process-harness.md`.  
M1b plan: `docs/superpowers/plans/2026-07-26-m1b-http-ping-pong.md`.  
M1d plan: `docs/superpowers/plans/2026-07-26-m1d-ollama-executor.md`.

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
npm test              # 86 tests (1 skipped live Ollama)
npm run build

# start node (fake executor, default), then test from another terminal
npm run mesh-node -- start --port 8787
npm run mesh-client -- ping --url http://127.0.0.1:8787
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"

# start node with Ollama executor (requires Ollama running locally)
npm run mesh-node -- start --port 8787 --executor ollama
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello"

# M1c+ (not yet wired)
npm run mesh-node -- doctor
# orchestration helpers (dev local / two-node) land in M1c
```

## Current repo state

**M1d complete** — Ollama executor adapter wired per [M1d plan](superpowers/plans/2026-07-26-m1d-ollama-executor.md).

- **Apps:** `mesh-node` (`start --executor fake|ollama`), `mesh-client` (`ping`, `chat`)  
- **Adapters:** `transport-http`, `session-sqlite`, `executor-ollama`  
- **Packages:** `protocol`, `domain`, `identity`, `sessions`, `node-core`, `client-core`, `testing`  
- **Harness:** `@mesh/testing` fake executor + in-process transport; SQLite for app bootstrap  
- **Tests:** `npm test` — 86 passing tests (1 skipped: live Ollama) (Vitest)  
- **Root scripts:** `build`, `typecheck`, `test`, `test:unit`, `mesh-node`, `mesh-client`  
- **Next:** M3 two-node LAN routing — client→A, execute on B  
- **Docs:** research (`docs/research/research-02.md`), goal (`docs/GOAL.md`), libraries (`docs/LIBRARIES.md`), agent guide (`CLAUDE.md`)

## Security defaults for setup

- Default config is strict (no public anonymous code execution).  
- Development overrides require an explicit flag.  
- Never commit key material, `.env` secrets, or session stores with real prompts.  
- Prefer temporary identities and temp dirs for local `mesh-node` / `mesh-client` runs.

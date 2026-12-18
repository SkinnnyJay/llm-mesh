# Mesh Lab

A local debugging UI that runs a small mesh and shows each hop. Insecure by design and not part of production builds.

It draws clients, nodes and inference as concentric rings with live wire hops, and a
supervisor starts and stops nodes and clients and sends chat. It refuses to start
without an explicit env gate.

## Security

| Rule | Detail |
|---|---|
| Opt-in | Refuses to start unless `MESH_LAB=1` |
| Bind | Default `127.0.0.1` only; non-loopback needs `MESH_LAB_ALLOW_REMOTE=1` |
| Content | Message **previews** may appear in the UI/SSE — never enable on shared hosts |
| Isolation | Lives under `devtools/`; excluded from default `npm run build` / `verify` |

This is **not** a mesh control plane. Production `mesh-node` gains no admin routes.

## Run

```bash
# from repo root
npm run lab
# opens http://127.0.0.1:8800
```

Or:

```bash
npm run lab:build
MESH_LAB=1 npm run start --workspace mesh-lab -- start
```

Env:

| Variable | Default | Meaning |
|---|---|---|
| `MESH_LAB` | unset | Must be `1` to start |
| `MESH_LAB_HOST` | `127.0.0.1` | Bind host |
| `MESH_LAB_PORT` | `8800` | Bind port |
| `MESH_LAB_ALLOW_REMOTE` | unset | Allow non-loopback bind when `1` |
| `MESH_LAB_BUILD` | unset | When `1`, `npm run build` also runs `lab:build` |

## API (loopback)

- `GET /api/health`
- `GET /api/topology`
- `GET /api/events/recent`
- `GET /api/events` (SSE)
- `GET /api/actors/:id` — live-refreshed **full metadata** for node/client/inference
- `POST /api/nodes` · `DELETE /api/nodes/:id` · `POST /api/nodes/:id/restart`
- `POST /api/clients` · `DELETE /api/clients/:id`
- `POST /api/clients/:id/chat` `{ "message": "…" }`
- `POST /api/workflows/run`

### Actor metadata

**Node** detail includes identity (`nodeId`, `publicKey`), bind (`baseUrl`,
`dataDir`, libp2p addrs), runtime (`startedAtMs`, `uptimeMs`, `transport`,
`sessionCount`, `peerCount`), policy claims (`trustProfile`, `executors`,
`protocol`), peers, signed profile verification, and attestation presence.

**Client** detail includes gateway binding (`gatewayId`, `gatewayNodeId`,
`gatewayBaseUrl`), session (`sessionId`, `turnCount`, `messageCount`), traffic
(`lastRequestId`, `lastLatencyMs`, `lastStage`), and lab-only prompt/reply
previews.

## Stack

- Supervisor: Fastify + `mesh-node` / `mesh-client` (in-process spawn)
- UI: Vite + React + Tailwind v4 + shadcn/ui + `@xyflow/react` + Zustand (UI-only)

## Remove / exclude

The default `npm run build` does not build this package. To remove it entirely:

1. Delete `devtools/mesh-lab` and `tests/e2e/lab-gate.test.ts`.
2. In the root `package.json`, remove `"devtools/*"` from the workspaces and the `lab:build` and `lab` scripts.
3. Remove the two `devtools/mesh-lab` projects from `scripts/typecheck.sh` and the one in `scripts/check-test-coverage.mjs`, and the `devtools/mesh-lab` entries from `tsconfig.tests.json`.
4. In `tests/scripts.test.ts`, remove the expected `devtools/mesh-lab` typecheck call. Remove `"devtools"` from the directory lists there and in `tests/log-fields.test.ts`.
5. Run `npm install`, set the test count in `docs/SETUP.md` to the new total, then run `npm run verify`.

# Dependencies

What the mesh depends on, and why. Exact versions live in each workspace's
`package.json` and in `package-lock.json`. Do not add a dependency that is not
listed here without an ADR under [`adr/`](adr/).

Package manager: npm workspaces. Node.js 20.19.3 or later.

## Runtime

| Dependency | Used for | Notes | ADR |
|---|---|---|---|
| `zod` | Validation at every public factory and boundary | Network and persistence schemas bound string and array sizes; parse once at the edge | |
| `canonicalize` | RFC 8785 canonical JSON for every signature | Never sign `JSON.stringify` output | [0001](adr/0001-protocol-wire-invariants.md) |
| Web Crypto, `@noble/curves`, `@noble/hashes` | Ed25519 identity and hashing | Web Crypto first; Noble for parity vectors and as a portable fallback | [0002](adr/0002-peerid-nodeid-binding.md) |
| `fastify`, `@fastify/sse` | HTTP and server-sent events transport | Confined to the HTTP adapter and app wiring | |
| `libp2p` and the `@libp2p/*`, `@chainsafe/*` set, `@multiformats/multiaddr`, `uint8arraylist` | Peer-to-peer transport, GossipSub, NAT services, Kademlia routing | Optional; upgrade the set as a unit; no default bootstrap peers | [0005](adr/0005-libp2p-peer-allowlist.md), [0007](adr/0007-nat-traversal-autonat-dcutr.md), [0008](adr/0008-kad-dht-peer-routing.md) |
| `bonjour-service` | mDNS discovery on a LAN | Discovered peers are always `public` | [0022](adr/0022-discovered-peer-budget.md) |
| `nostr-tools` | Optional internet discovery over Nostr relays | Off by default, no default relay list | [0009](adr/0009-nostr-discovery.md) |
| `better-sqlite3`, `kysely` | Durable session store | One query layer; the memory store covers tests | |
| `pino` | Structured, content-free logs | File sink only; never log prompts, output, secrets or checkpoints | |
| `commander` | CLI argument parsing | Apps only; parsed options are validated with Zod | |
| `yaml` | Node and client config files | Always parsed through a strict Zod schema | |
| `@opentelemetry/api` | Tracing port in `@mesh/observability` | Attribute allowlist; no-op until an app registers an SDK | [0012](adr/0012-opentelemetry-tracing.md) |
| `@opentelemetry/sdk-trace-node`, `@opentelemetry/exporter-trace-otlp-http` | Trace export from the apps | Apps only, active when `MESH_OTEL_ENDPOINT` is set | [0012](adr/0012-opentelemetry-tracing.md) |
| `acpx` | CLI-agent executor | Not a package dependency; looked up on `PATH` | [0011](adr/0011-cli-agent-executor.md) |

## Development

| Dependency | Used for | ADR |
|---|---|---|
| `typescript`, `@types/*` | Build and typecheck | |
| `vitest`, `fast-check` | Unit, contract, end-to-end and property tests | |
| `@opentelemetry/sdk-trace-base` | Capturing spans in tests | [0012](adr/0012-opentelemetry-tracing.md) |
| `@biomejs/biome` | Formatting and linting, including the `useEffect` ban | [0023](adr/0023-biome-bans-useeffect.md) |

## Mesh Lab only

`devtools/mesh-lab` is an optional developer UI, outside the default build. It
uses React, Vite, Tailwind CSS, shadcn/ui components (Radix, `clsx`,
`class-variance-authority`, `tailwind-merge`, `lucide-react`), `@xyflow/react`
and `zustand`. None of these belong in the protocol or core packages. See
[ADR 0013](adr/0013-mesh-lab-app-ui.md).

## Rules

- Core packages never import an adapter library (`fastify`, `libp2p`,
  `nostr-tools`, `@opentelemetry/sdk-*`) or a UI library.
- Fan-out over peers is bounded; no unbounded `Promise.all`.
- Executors and background loops honour `AbortSignal`
  ([ADR 0006](adr/0006-executor-cancellation-abortsignal.md)).
- No ORM beside `kysely`.

# Libraries — phased inventory & research

Living catalog of libraries for LLM Mesh. Each section is researched **one at a time** (research → write → review → next). Implementations sit behind interfaces where noted.

**Package manager:** npm workspaces  
**Design spec:** [2026-07-25-llm-mesh-design.md](specs/2026-07-25-llm-mesh-design.md)  
**Full thesis:** [research-02.md](archive/research/research-02.md)

## How to read this doc

| Column | Meaning |
|---|---|
| Phase | When we may add the dependency |
| Port | Interface / abstraction (if any) |
| Impl | Concrete package |
| Decision | adopt / evaluate / defer / reject |

Phases: **M1** (must) · **M1d–M3** (near) · **M5–M6** (trust/supply-chain) · **M7+** (P2P/Nostr) · **App-UI** (only if a UI ship)

## Index

| # | Section | Phase | Status |
|---|---|---|---|
| 1 | [Zod](#1-zod) | M1 | done |
| 2 | [Concurrency (`p-*`)](#2-concurrency-p-) | M1 | done |
| 3 | [Pino](#3-pino) | M1 | done |
| 4 | [Chalk](#4-chalk) | M1c | done |
| 5 | [Fastify](#5-fastify--sse) | M1 | done |
| 6 | [CLI (Commander)](#6-cli-commander) | M1c | done |
| 7 | [Noble crypto](#7-noble-crypto--web-crypto) | M1 | done |
| 8 | [SQLite + Kysely](#8-sqlite--kysely) | M1b | done |
| 9 | [Vitest + fast-check](#9-vitest--fast-check) | M1 | done |
| 10 | [Zustand](#10-zustand) | App-UI | done (lab only) |
| 11 | [Nostr discovery](#11-nostr-discovery) | M7+ | done |
| 12 | [libp2p + GossipSub](#12-libp2p--gossipsub) | M7 | done |
| 13 | [mDNS](#13-mdns) | M3 | done |
| 14 | [Sigstore / SLSA](#14-sigstore--slsa) | M6 | done |
| 15 | [YAML config](#15-yaml-config) | M1 | done |
| 16 | [OpenTelemetry](#16-opentelemetry) | Phase C1 | done |
| 17 | [JCS canonicalize](#17-jcs-canonicalize) | M1a | done |
| 18 | [ACPX (CLI-agent executor)](#18-acpx-cli-agent-executor) | M5+ | done |
| 19 | [Biome](#19-biome) | App-UI | done (one rule) |

---

## Document quality rating (before library research + red-team)

Scored against goal (local-first zero-trust mesh, no required central service) and surface (`mesh-node` + `mesh-client`, npm, harness-first).

| Dimension | Score /10 | Notes |
|---|---|---|
| Goal clarity | 9 | Strong north star and invariants |
| Surface consistency | 7 | Dual binaries locked; some docs still say “CLI/SDK” vaguely |
| Zero-trust mapping | 6 | Principles strong; few concrete lib↔port bindings |
| Decentralization adapters | 5 | Nostr/libp2p named, not inventoried or phased cleanly |
| Library inventory | 3 | Only research §21 list; no adopt/defer decisions |
| Interface discipline | 7 | Ports listed; factory/Zod rules clear |
| Cross-doc consistency | 6 | SETUP dep graph lags thin-package decision |
| M1 actionability | 7 | Clear exit; missing pinned versions |
| **Overall (before)** | **6.3** | Design-ready; library/security adapter detail thin |

After pass: see [rating after](#document-quality-rating-after).

---

## Red-team review (goal + surface)

**Attacker mindset:** docs that let an agent ship the wrong architecture, required central deps, or UI/P2P libs into core.

| Finding | Severity | Fix |
|---|---|---|
| No phased library inventory; Nostr/libp2p easy to pull early | High | Added `docs/LIBRARIES.md` + spec §7 refs |
| `p-concurrency` / `p-schedule` named without vetting | Med | Researched: reject / 404; sindresorhus set adopted |
| Zustand could be mistaken for session state | Med | §10 defer; forbidden in core |
| GOAL still said “Client SDK + CLI” / one-binary vibe | Med | Dual binaries wording |
| SETUP dependency graph lagged thin packages | Med | Updated graph + LIBRARIES link |
| README omitted library catalog | Low | Linked `docs/LIBRARIES.md` |
| CLAUDE lacked dependency gate | Med | Must read LIBRARIES; ADR to add deps |
| Spec had no lib section | Med | Spec §7 inventory table |
| Chalk/Fastify/Nostr could leak into core | Med | Explicit “never in core” matrix |
| Research still historical on some scripts | Low | Header notes npm; active docs are source of truth |

---

<!-- Sections appended below, one research cycle at a time -->

## 1. Zod

| Field | Value |
|---|---|
| Phase | **M1** (day one) |
| Decision | **Adopt** |
| Package | `zod` |
| Current npm | `4.4.3` (2026-07 check) |
| Port | Construction / boundary validation (not a runtime “ZodPort”) |
| Docs | https://zod.dev · https://github.com/colinhacks/zod |

### Role in mesh

Validate **untrusted and public construction edges**: CLI args, config, wire envelopes, persistence reads, discovery records, executor API responses, factory/manager entrypoints. Infer types via `z.infer<typeof Schema>`. After parse, domain code uses branded/typed values and **does not re-parse** on hot paths (design A+B).

### Abstraction

```ts
// packages/*/src/*.schema.ts  — schemas own the wire/config shape
// factories call schema.safeParse / parse once at the edge
// domain functions accept z.infer<typeof X> or branded aliases
```

No interface wrapper around Zod itself — Zod **is** the schema DSL. Swap cost is high; treat as foundational (ADR).

### Why this lib

- TypeScript-first; single source of truth for types + runtime checks  
- `.strict()`, `.max()` on strings/arrays — required for bounded parsing / DoS resistance  
- `safeParse` maps cleanly to mesh `Result` / typed errors  
- `discriminatedUnion` fits execution events and envelope payload types  
- Actively maintained; Zod 4 is current line on npm  

### Rules for us

1. Every network/persistence schema: max string lengths, max array lengths, numeric ranges, `.strict()` where security-sensitive.  
2. Factories/managers: parse on entry; return domain types.  
3. Do not Zod-validate trusted in-memory objects in placement/scoring loops.  
4. Sanitize parse errors before sending to peers/clients (no raw internal paths).  
5. Prefer `safeParse` at protocol boundaries; `parse` OK in tests and trusted config boot if process should exit.  

### Reject / avoid

- Replacing Zod with class-validator / io-ts for greenfield TS — no benefit here  
- “Zod everywhere” including inner token streaming — hot-path cost  

### Section review (self)

- Aligns with design A+B and research §8.  
- Version pin deferred to lockfile at M1 bootstrap (`^4.4.3` acceptable).  
- No contradiction with dual-binary or npm choice.  

---

## 2. Concurrency (`p-*`)

| Field | Value |
|---|---|
| Phase | **M1** (node-core queues); retries harden in M3–M4 |
| Decision | **Adopt** sindresorhus set; **reject** `p-concurrency` / `p-schedule` |
| Port | Internal: bounded `ExecutionQueue` / `PeerWorkPool` wrappers (optional thin facades) |

### Packages researched (2026-07)

| Package | npm | Verdict |
|---|---|---|
| `p-limit` | 7.3.1 | **Planned** — simple concurrency cap (not installed until first use) |
| `p-queue` | 9.3.3 | **Planned** — execution admission queue (priority, pause, timeout) |
| `p-map` | 7.0.6 | **Planned** — map peer lists with limit (never unbounded) |
| `p-retry` | 8.0.0 | **Planned** — dial/placement retries with budget |
| `p-timeout` | 7.0.1 | **Planned** — handshake / executor stall bounds |
| `p-throttle` | 8.1.0 | **Evaluate** — only if rate-limit needs throttle vs queue |
| `p-all` | 5.0.1 | **Defer** — prefer `p-map` + explicit limit |
| `p-concurrency` | 2.0.2 (last touch ~2022) | **Reject** — decorator-oriented, stale; overlaps `p-limit` |
| `p-schedule` | **404 — does not exist** | **Reject name** — use native timers / later job lib if needed |

### Role in mesh

- Cap concurrent executions and outbound dials  
- Bounded peer fan-out  
- Idempotent retries with jitter (never retry policy deny / bad signature)  
- Timeouts on streams and health checks  

### Abstraction

```ts
export interface WorkQueue {
  add<T>(task: () => Promise<T>, opts?: { priority?: number; signal?: AbortSignal }): Promise<T>;
  size: number;
  pending: number;
  clear(): void;
}
// Default impl: p-queue. Tests can inject a fake queue.
```

Core must not scatter raw `p-queue` imports across domain — wrap in `node-core` resource managers. Apps/adapters may use `p-limit` locally for simple cases.

### Rules

1. No unbounded `Promise.all` over peers.  
2. Every background loop respects `AbortSignal`.  
3. Retries require idempotency keys.  
4. Exponential backoff + jitter; finite budgets.  
5. Prefer ESM-compatible versions (current `p-queue` is `"type": "module"`).  

### Section review (self)

- Matches research §20 guidance.  
- Clarifies user-mentioned `p-concurrency` / `p-schedule`: not our stack.  
- Facade keeps swap/testability without inventing a framework.  

---

## 3. Pino

| Field | Value |
|---|---|
| Phase | **M1** |
| Decision | **Adopt** `pino`; `pino-pretty` **not wired** (no terminal log mirror) |
| Package | `pino@10.3.1` |
| Port | `MeshLogger` facade in `@mesh/logging` — file sink only, no terminal mirror |
| Docs | https://getpino.io |

### Role in mesh

Structured, content-free operational logs: `timestamp`, `level`, `component`, `nodeId`, `requestId`, `sessionId`, `peerId`, `event`, `durationMs`, `errorCode`.

### Abstraction

```ts
export interface MeshLogger {
  child(bindings: Record<string, unknown>): MeshLogger;
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}
// Impl: Pino. Tests: silent / memory sink.
```

### Rules

1. **Never** log prompts, model output, secrets, raw checkpoints, private keys.  
2. Use `redact` paths as defense-in-depth; primary control is not putting sensitive fields in log objects.  
3. Child loggers bind `requestId` / `sessionId` / `peerId`.  
4. Core packages import `MeshLogger`, not `chalk` or `pino-pretty`.  
5. No terminal log mirror — file sink only. Human CLI output goes through stdout/stderr directly.  

### Section review (self)

- Aligns with research §30 and zero-trust observability.  
- Facade satisfies “abstracted where it makes sense.”  

---

## 4. Chalk

| Field | Value |
|---|---|
| Phase | **M1c** (CLI delight) |
| Decision | **Planned** in apps only (not installed until first CLI color use) |
| Package | `chalk@5.6.2` (ESM) |
| Port | None in core — presentation helper in `apps/mesh-*` only |
| Docs | https://github.com/chalk/chalk |

### Role in mesh

Human terminal styling for `mesh-node` / `mesh-client` output. Green success, yellow warn, red deny/fail, dim metadata.

### Abstraction

Do **not** wrap Chalk in domain packages. If tests need color-free assertions, pass `--no-color` / `NO_COLOR` and assert on plain text or `--json` events.

### Rules

1. Core packages **must never** import `chalk`.  
2. Meaning must not depend on color alone (`--json` always available).  
3. Honor `NO_COLOR`, `--no-color`, and Chalk’s `supportsColor` / `level`.  
4. Prefer `new Chalk({ level: 0 })` in test helpers when forcing plain output.  

### Section review (self)

- Matches research §19.1.  
- Correctly scoped to apps — avoids presentation leaking into protocol.  

---

## 5. Fastify + SSE

| Field | Value |
|---|---|
| Phase | **M1** |
| Decision | **Adopt** `fastify` + official `@fastify/sse` |
| Packages | `fastify@5.12.8`, `@fastify/sse@0.5.0` |
| Port | `PeerTransport` — HTTP adapter implements it; core never imports Fastify types |
| Docs | https://fastify.dev · https://github.com/fastify/sse |

### Role in mesh

POC data/control plane over HTTP: handshake, capabilities, sessions, message POST, SSE/chunked execution events. Easy local debug and integration tests.

### Abstraction

```ts
export interface PeerTransport {
  listen(handler: IncomingRequestHandler): Promise<readonly PeerEndpoint[]>;
  dial(peer: PeerAddress, signal?: AbortSignal): Promise<PeerConnection>;
  close(): Promise<void>;
}
// adapters/transport-http → Fastify + @fastify/sse
// later: adapters/transport-libp2p must pass same contract suite
```

### Why `@fastify/sse` (official)

- First-party Fastify plugin (`/fastify/sse`)  
- Async iterable / generator `send` with backpressure  
- `replay(lastEventId)` maps to our sequence resume story  
- Prefer over third-party `fastify-sse-v2` for long-term maintenance  

### Rules

1. Set body/frame size limits before parsing.  
2. Wire Zod validation at route edge (or pre-handler); do not rely on Fastify JSON schema alone for mesh envelopes.  
3. Propagate `AbortSignal` / request close into executor cancel.  
4. Keep Fastify confined to the HTTP transport adapter + app wiring.  

### Section review (self)

- Matches research HTTP/SSE POC and transport interface.  
- Official SSE plugin is a clear upgrade vs vague “SSE somehow.”  

---

## 6. CLI (Commander)

| Field | Value |
|---|---|
| Phase | **M1a–M1c** |
| Decision | **Adopt** `commander`; **defer** `clipanion` |
| Package | `commander@15.0.0` |
| Port | None — apps only. Parsed argv → Zod config/command schemas |

### Comparison

| Lib | Notes | Verdict |
|---|---|---|
| `commander` | Stable 15.x, subcommands, wide knowledge | **Adopt** for `mesh-node` + `mesh-client` |
| `clipanion` | Type-safe, used by Yarn; currently `4.0.0-rc.4` | **Defer** until stable or strong need |
| `yargs` | Fine, heavier pirate UX | Skip — no advantage here |

### Abstraction

```ts
// apps parse argv with commander → plain object
// then CommandSchema.safeParse(obj) (Zod) → typed command
// business logic lives in client-core / node-core, not in commander actions
```

### Rules

1. Keep action handlers thin.  
2. Zod validates after Commander parse.  
3. Dual binaries share a small `cli-kit` helper only if duplication hurts (extract later).  

### Section review (self)

- Stable choice fits npm + agent-friendly docs.  
- Preserves Zod-at-construction rule.  

---

## 7. Noble crypto + Web Crypto

| Field | Value |
|---|---|
| Phase | **M1** (identity package first) |
| Decision | **Adopt** Web Crypto Ed25519 as **primary** on Node ≥20.19.3; **`@noble/curves` + `@noble/hashes`** for golden vectors + portable fallback (eng review D7 → A) |
| Packages | Node `globalThis.crypto.subtle`; `@noble/curves@2.2.0`, `@noble/hashes@2.2.0` |
| Port | `IdentityProvider` |
| Engines | `node >= 20.19.3` (Ed25519 stable) |

### Abstraction

```ts
export interface IdentityProvider {
  getNodeId(): Promise<NodeId>;
  getPublicKey(): Promise<Uint8Array>;
  sign(message: Uint8Array): Promise<Uint8Array>;
  verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean>;
}
```

Implementations: `identity-memory` (tests), `identity-file` (dev), later `identity-keychain`.

### Rules

1. **Do not** invent crypto protocols or hand-rolled curves.  
2. Sign **canonical** bytes only (JCS — ADR/LIBRARIES §17).  
3. Domain separation strings on every signature type.  
4. Algorithm allowlists on the wire (`ed25519`, `sha256` / `blake3`).  
5. Prefer audited Noble + platform Web Crypto; never depend on a random “crypto helper” npm.  
6. **M1a gate:** WebCrypto↔Noble parity goldens (sign/verify both directions) — eng review D17 → C.  

### Section review (self)

- Matches research §9 and zero-trust identity.  
- Clear port vs impl split.  

---

## 8. SQLite + Kysely

| Field | Value |
|---|---|
| Phase | **M1b** (real write path); memory adapter for unit/contract |
| Decision | **Adopt** `better-sqlite3` + **`kysely`**; **reject dual ORM** (no Drizzle alongside) |
| Packages | `better-sqlite3@13.0.1`, `kysely@0.29.4` |
| Port | `SessionStore` |

### Why this pair

- Sync, fast, simple local POC persistence (matches research)  
- Kysely: typed SQL without heavy ORM magic; good for compare-and-swap session versions  
- Drizzle is fine elsewhere — pick one; Kysely is enough for our session/checkpoint tables  

### Abstraction

```ts
export interface SessionStore {
  get(sessionId: SessionId): Promise<SessionRecord | null>;
  put(record: SessionRecord, expectedVersion?: number): Promise<Result<void, ConflictError>>;
  // …
}
// adapters: session-memory, session-sqlite (better-sqlite3 + kysely)
```

### Rules

1. SQLite is default for running node; memory for tests.  
2. Migrations owned by sessions package / sqlite adapter.  
3. Never store prompts in logs; DB files are sensitive — temp dirs in dev, gitignore data dirs.  
4. Native module: require Node (not Bun) for CI truth.  

### Section review (self)

- Matches B+C session decision.  
- Single query layer avoids research “don’t pick both.”  

---

## 9. Vitest + fast-check

| Field | Value |
|---|---|
| Phase | **M1** (harness-first) |
| Decision | **Adopt** `vitest` and `fast-check`; **Planned** `@fast-check/vitest` (plain `fast-check` inside a vitest `it` needs no adapter) |
| Packages | `vitest@4.1.10`, `fast-check@4.9.0` (installed, pinned exact); `@fast-check/vitest@0.4.1` (planned) |
| Port | Contract suite helpers in `@mesh/testing` (not a third-party port) |

### Role

Unit, contract, integration, property tests. Vitest projects: `default` (packages/apps/adapters + non-e2e `tests/`), `contract` (every file running a shared contract suite; `passWithNoTests: false` so an empty selection fails loudly), `e2e`, `evals`. `test:security` still slices by path.

### Rules

1. Value-added tests only.  
2. Deterministic seeds for property tests in CI.  
3. Contract suites: `executorContract(factory)`, etc.  
4. E2E dumps redacted traces on failure.  
5. No fixed ports; temp dirs; cleanup on fail.  

### Section review (self)

- Aligns with design §6 and research test pyramid.  

---

## 10. Zustand

| Field | Value |
|---|---|
| Phase | **App-UI only** (`devtools/mesh-lab`) |
| Decision | **Adopted for Mesh Lab only** — **do not** add to core, node-core, or client-core |
| Package | `zustand@5.0.14` in `devtools/mesh-lab` |
| Port | N/A for mesh protocol |

### Findings

Zustand is a **React** (and vanilla store) UI state library. Mesh session/journal state belongs in `SessionStore` + client journal, not a global UI store.

### Rules

1. Forbidden in protocol/identity/sessions/node-core.  
2. Allowed in `devtools/mesh-lab` for ephemeral UI (selected peer, packet overlays). See [ADR 0013](adr/0013-mesh-lab-app-ui.md).  
3. Never treat Zustand as source of truth for sessions or trust.

### Related App-UI stack (lab only)

Also scoped to `devtools/mesh-lab` (not in default `build:topo`): React 19, Vite, Tailwind v4, shadcn/ui (Radix), `@xyflow/react`. Runtime gated by `MESH_LAB=1`.

### Section review (self)

- Prevents “cool lib” leak into decentralized runtime.  
- Clarifies user “Zustard” → Zustand.  

---

## 11. Nostr discovery

| Field | Value |
|---|---|
| Phase | **M7d — shipped** (after owned LAN + failover demo) |
| Decision | **Adopted** `nostr-tools@2.24.1` (pinned exact) in `adapters/discovery-nostr`, off by default, no default relay set — see [ADR 0009](adr/0009-nostr-discovery.md). NDK evaluated and not needed: one event kind and one filter did not justify the surface |
| Candidates | `nostr-tools@2.24.1` ✓, `@nostr-dev-kit/ndk@3.0.3` ✗ |
| Port | `DiscoveryProvider` |
| Required? | **No** — relays are operator-supplied, and every relay being down costs an announcement, not a node |

### Role in mesh

Optional internet discovery: publish/subscribe signed capability announcements (or pointers) via relays. Relays are **not** trust authorities. Discovery ≠ trust.

### Abstraction (as shipped)

```ts
export interface NostrDiscovery {
  advertise(): Promise<void>;
  browse(signal?: AbortSignal): AsyncIterable<DiscoveredPeer>;
  close(): Promise<void>;
}
// adapters/discovery-nostr; same shape as discovery-mdns, core has zero nostr imports
```

`createNostrDiscovery({ relays, nodeId, baseUrl, identity? })` — `relays` is required
and has no default. `mesh-node` wires it as `--nostr` / `--nostr-peers` /
`--nostr-relay`, and refuses to start if either feature is on without a relay.

### Security / privacy decisions (as shipped)

1. **Event shape:** NIP-78 addressable kind `30078`, `d` tag `mesh/1/node`, NIP-40 `expiration` tag. Addressable, not ephemeral, so a node browsing once after binding sees peers that announced earlier; replacement per (pubkey, kind, `d`) keeps one current record per node.  
2. **Content is thin:** protocol, node id, one dial address, self-declared trust profile, issued-at, expiry, public key, signature. No models, executors, capacity, or operator metadata — those stay behind an authenticated `GET /v1/profile`. Prompts and outputs never touch a relay.  
3. **Two signature layers:** the Nostr secp256k1 signature proves the event reached the relay intact; the inner Ed25519 signature over JCS canonical bytes binds `nodeId` to the key that signed it (ADR 0002). Only the inner one is trusted, and unsigned announcements are dropped by default.  
4. **Multi-relay, additive merge:** discovered peers are appended as `public`; static `--peer` entries keep their position and are never replaced or reordered by a relay.  
5. **Sybil/spam: unaddressed.** Anyone can publish a well-signed announcement for a node they control; admission is what keeps that cheap. Rate limits and PoW-at-admission remain unresearched.  
6. Research item research-02 §33.10 is closed by [ADR 0009](adr/0009-nostr-discovery.md).  

### Reject

- Making Nostr the only discovery path — static `--peer` and mDNS keep working with every relay down  
- A default relay list (a required central service under another name)  
- Trusting relay-provided identity without mesh signatures  
- Publishing capability blobs or profiles to relays  
- Shipping Nostr in M1–M4  

### Section review (self)

- Fits zero-trust + decentralized + “no required central/Nostr.”  
- Names concrete libs without locking versions into M1.  

---

## 12. libp2p + GossipSub

| Field | Value |
|---|---|
| Phase | **M7** production P2P (after HTTP POC + failover) |
| Decision | **Adopted for the mesh side**, pinned as a set: `adapters/transport-libp2p` carries real work, failover, gossip, a peer allowlist, the NAT services, and Kademlia peer routing (see below) |
| Snapshot (2026-07) | `libp2p@3.3.6`, `@libp2p/gossipsub@16.1.0`, `@libp2p/mdns@12.0.27`, `@libp2p/tcp@11.0.24`, `@chainsafe/libp2p-noise@17.0.0`, `@chainsafe/libp2p-yamux@8.0.1`, `@libp2p/circuit-relay-v2@4.2.10`, `@libp2p/autonat@3.0.25`, `@libp2p/dcutr@3.0.25`, `@libp2p/kad-dht@16.4.1`, `@libp2p/ping@3.1.10` |
| Ports | `PeerTransport`, `DiscoveryProvider` (and optionally gossip control-plane bus) |

### Role

Secure multiplexed streams, NAT/relay options, DHT/mDNS discovery, GossipSub for **small signed control-plane records** (capabilities, revocations) — not prompt plaintext.

### Abstraction

Same `PeerTransport` contract as HTTP adapter. Domain must not import `libp2p` types. Map libp2p PeerId ↔ mesh `NodeId` in an ADR (open research §33.4).

### Rules

1. Pin a **compatible set** of libp2p packages; upgrade as a unit.  
2. Prefer Noise (or established security module) — no custom handshake.  
3. Data plane still prefers direct authenticated streams; relays are fallback.  
4. GossipSub topics carry signed expiring records only.  
5. Must pass transport/discovery contract suites.  

### Spike status (`@mesh/transport-libp2p`)

`createLibp2pPeerTransport()` implements `PeerTransport` over tcp + noise + yamux and passes
`describePeerTransportContract` (`@mesh/testing/transport-contract`), the same suite the HTTP
adapter passes. `baseUrl` is a dialable multiaddr including the peer id; the execute stream is
NDJSON over protocol `/mesh/1/execute`.

GossipSub uses `@libp2p/gossipsub@16.1.0`, which peers `@libp2p/interface@^3` like the rest of
the pinned set — `@chainsafe/libp2p-gossipsub@14.x` targets interface v2 and needed a registrar
shim to survive the v3 stream-handler signature. With `gossip: true` the transport subscribes to
`mesh/1/capabilities` on `listen()` and publishes a signed, expiring `CapabilityRecord` whenever a
peer subscribes. A live two-node test (`tests/gossip-live.test.ts`) dials A↔B over loopback TCP and
asserts B receives and verifies A's record over a real mesh.

Wired today: `mesh-node start --transport libp2p|both --gossip` publishes signed capability
records; PeerId ↔ NodeId binding is ADR 0002; circuit-relay v2 via `--relay`/`--relay-server`;
capabilities + checkpoint get/rehydrate over libp2p protocols as well as HTTP.

M7 closed the operator gap: a gateway routes real client work to libp2p-only workers, kill-node
failover carries a signed checkpoint between them over libp2p, and `--allowed-peer` installs a
connection gater that refuses non-listed peers in both directions (ADR 0005, empty by default).
`tests/e2e/m7-libp2p-gate.test.ts` gates the route, the failover, the allowlist, and a live gossip
record against nodes started the way an operator starts them.

M7b added the NAT services, pinned to the same `@libp2p/interface@^3` set: `@libp2p/autonat@3.0.25`
(peers dial our observed addresses back, so a node learns its own reachability) and
`@libp2p/dcutr@3.0.25` (simultaneous dial over a relayed connection, upgrading it to direct).
`createLibp2pPeerTransport({ autoNat, dcutr })` registers them, either one pulls in `identify`
because both read the addresses it observes, and `mesh-node start --autonat` / `--dcutr` (or
`MESH_AUTONAT=1` / `MESH_DCUTR=1`) expose them. Off by default, and a startup error without a
libp2p listener, like `--relay` and `--allowed-peer`.

`tests/libp2p-nat.test.ts` proves the protocols are answered when enabled, unanswered by default,
and that a signed execute stream still works with autonat + dcutr + relay all on. It **cannot**
prove a hole punch: it runs on loopback, where there is no NAT. Real verification needs two hosts
behind separate routers and a reachable relay — see ADR 0007 for the proven/unproven split.

M7c added Kademlia peer routing: `@libp2p/kad-dht@16.4.1` (with `@libp2p/ping@3.1.10`, which it
declares as a service dependency), both peering `@libp2p/interface@^3` like the rest of the set.
`createLibp2pPeerTransport({ dht, bootstrapPeers })` registers it on the mesh's own protocol
`/mesh/1/kad/1.0.0` — **not** `/ipfs/kad/1.0.0`, so a mesh node never joins the public Amino DHT —
with `passthroughMapper` (the default mapper drops private addresses, which would make every
LAN peer unroutable) and `clientMode: false` (auto server mode waits for a public address, so a
LAN mesh would be all clients and answer nothing). `transport.findPeer(peerId)` wraps
`peerRouting.findPeer` and returns one dialable multiaddr or null. `mesh-node start --dht`
`--bootstrap <multiaddr>` (or `MESH_DHT=1` / `MESH_BOOTSTRAP_PEERS`) expose it; off by default,
and a startup error without a libp2p listener, like the flags above.

**There is no default bootstrap set, hardcoded or otherwise.** A DHT searches a network you have
already joined; operators supply the peer that lets a node join. `tests/libp2p-dht.test.ts` and
`tests/e2e/m7c-dht-gate.test.ts` gate both halves: a third node routes to a peer nobody configured,
*and* the same query finds nothing with no bootstrap peer. Neither proves scale, churn, or
resistance to Sybil/eclipse/record poisoning — see ADR 0008.

Still open: multi-host proof of NAT traversal (the services are wired but only loopback-tested),
DHT behaviour at scale and under adversaries, a public relay set, WAN address advertisement, and
backpressure tuning beyond libp2p defaults.

### Section review (self)

- “Gosip” → GossipSub clarified.  
- Keeps decentralization without required libp2p in M1.  

---

## 13. mDNS

| Field | Value |
|---|---|
| Phase | **M3** (two-node LAN); static discovery first in M1 |
| Decision | **Adopt** `bonjour-service`; `@homebridge/ciao` and `@libp2p/mdns` not needed |
| Package | `bonjour-service@1.4.3` (shipped in `adapters/discovery-mdns`) |
| Also considered | `@homebridge/ciao@1.3.10`, `multicast-dns@7.2.5` (low-level), `@libp2p/mdns@12.x` (with libp2p) |
| Port | `DiscoveryProvider` |

### Role

Advertise `_mesh-node._tcp` with minimal TXT (`nodeId`, `protocol=mesh/1`, `port`). Full signed capabilities fetched over authenticated connection.

### Rules

1. Discovery ≠ trust — `mesh-node start --mdns-peers` adds what it finds as **public** peers, so an unauthenticated multicast record can never attract private work.  
2. Merge peer tables; keep pinned peers.  
3. Spike macOS multi-interface behavior before locking (research §33.12).  
4. Static provider remains sufficient if mDNS fails.  

### Section review (self)

- Phased correctly after static; interface-ready.  

---

## 14. Sigstore / SLSA

| Field | Value |
|---|---|
| Phase | **M6** attestation / supply chain |
| Decision | **Defer**; evaluate `sigstore` / `@sigstore/verify` + Cosign in CI |
| Packages (snapshot) | `sigstore@5.0.0`, `@sigstore/verify@4.1.0` |
| Port | `AttestationProvider` |

### Role

Signed releases, artifact digests, strict clients rejecting unsigned/mismatched nodes. SLSA provenance in GitHub Actions; TUF concepts for updates.

### Rules

1. POC may allow explicit unsigned dev builds.  
2. Signed policy ≠ enforced runtime without hardware/runtime evidence.  
3. Behind `AttestationProvider`; core policy consumes decisions, not Sigstore types.  

### Section review (self)

- Matches M6 and zero-trust “claims ≠ facts.”  

---

## 15. YAML config

| Field | Value |
|---|---|
| Phase | **M1** |
| Decision | **Adopt** `yaml@2.9.0` + Zod parse |
| Port | Config loader → Zod schema (no separate YAML port) |

### Role

Human-facing node/client config. Parse YAML → unknown → Zod `.strict()` schema → domain config.

### Rules

1. Never trust YAML without Zod.  
2. Default config is secure; unsafe overrides need explicit flags.  
3. Reject unknown top-level keys in production profiles.  

### Section review (self)

- Matches research human config + Zod boundary.  

---

## 16. OpenTelemetry

| Field | Value |
|---|---|
| Phase | **Phase C1 (shipped 2026-07-28)** — unblocked via ADR 0012 + product override |
| Decision | **Adopt** `@opentelemetry/api@1.9.1` (in `@mesh/observability`); **Planned/Adopt carefully** SDK (`@opentelemetry/sdk-trace-node@2.10.0`, `@opentelemetry/exporter-trace-otlp-http@0.221.0`) — app-edge only |
| Port | `MeshTracer` in `packages/observability` — noop default, OTel-backed via global registry |
| ADR | [ADR 0012](adr/0012-opentelemetry-tracing.md) |
| Deferred spec | [2026-07-27-opentelemetry-deferred-spec.md](archive/specs/2026-07-27-opentelemetry-deferred-spec.md) — shipped; see header |

### What shipped

- `packages/observability` — `MeshTracer`/`MeshSpan` port, `noopTracer()`, `getMeshTracer(name)` backed by `@opentelemetry/api` global registry (noop until SDK registered)
- Three spans: `mesh.client.request` (mesh-client), `mesh.request.admit`, `mesh.peer.forward` (node-core)
- App-edge OTLP: `bootstrapOtel()` in both apps, active only when `MESH_OTEL_ENDPOINT` is set
- Day-one privacy gate test: distinctive prompt substring never appears in exported spans
- Attribute allowlist: only `mesh.request_id`, `mesh.session_id`, `mesh.peer` — no prompt, output, or payload fields

### Rules

1. **Content-free spans only** — the `SafeSpanAttributes` allowlist in `@mesh/observability` is normative; no attribute outside it may be added without an ADR update.
2. **No `@opentelemetry/sdk-*` in any package under `packages/`** — SDK is app-edge only.
3. **Export failure must not fail requests** — `MeshSpan.end()` swallows all exporter errors.
4. **Default off** — `getMeshTracer()` returns a noop tracer until an app registers an SDK provider.
5. Pino remains the primary observability path; spans are supplemental cross-hop tracing only.
6. Never auto-instrument HTTP bodies or use GenAI prompt conventions (e.g., `gen_ai.prompt`).
7. Prometheus metrics: not shipped; evaluate later if needed.

### Section review (self)

- ADR 0012 details the rejected alternatives (auto-instrument, required collector, pure-TS port).
- Privacy gate test exercises the runtime allowlist filter (`packages/observability/tests/tracer.test.ts`).
- SDK packages added to apps match M7+ multi-hop debugging need; re-evaluate if SDK versions diverge from `@opentelemetry/api` compatibility matrix.  

---

## 17. JCS canonicalize

| Field | Value |
|---|---|
| Phase | **M1a** (before any signed-envelope claim) |
| Decision | **Adopt** (eng review D5 → A) |
| Package | `canonicalize` (RFC 8785 / JCS; IETF appendix JS impl) |
| Port | `canonicalBytes(value): Uint8Array` in `protocol` — never sign `JSON.stringify` output |

### Rules

1. Golden vectors required in M1a.  
2. Domain-separated signatures cover canonical payload bytes only.  
3. ADR: “JCS for mesh/1 signed records.”  

### Section review

- Locked in `/plan-eng-review` scope slice A + architecture issue 1.  

---

## 18. ACPX (CLI-agent executor)

| Field | Value |
|---|---|
| Phase | **M5+ → shipped in D-batch (2026-07-28)** |
| Decision | **Adopted** — subprocess+NDJSON adapter; `acpx` optional on PATH; fake binary in CI |
| Package | `acpx` (npm, OpenClaw, **alpha** — wired by PATH; no lockfile pin yet; optional peerDep) |
| Port | `Executor` — `adapters/executor-cli-agent` (`@mesh/executor-cli-agent`) |
| Full research | [`docs/research/2026-07-27-acpx-cli-agent-executor.md`](archive/research/2026-07-27-acpx-cli-agent-executor.md) |
| ADR | [`docs/adr/0011-cli-agent-executor.md`](adr/0011-cli-agent-executor.md) |

### Role in mesh (shipped)

Normalizes talking to local CLI coding agents (Claude Code, Codex CLI, Cursor CLI) behind one subprocess+NDJSON surface, as an `Executor` adapter alongside fake and Ollama — instead of one bespoke adapter per agent CLI or hand-rolled ACP (Agent Client Protocol) integration.

**Wire:** `mesh-node start --executor cli-agent --cli-agent-agent <claude|codex|cursor> [--cli-agent-binary <path>] [--cli-agent-workspace-root <dir>] [--cli-agent-allowed-env KEY] [--cli-agent-timeout-seconds N]`. ACPX argv includes `--auth-policy fail` so missing Claude OAuth fails fast (`Authentication required`) instead of hanging until timeout. Live matrix: `MESH_CLI_AGENT_LIVE=1` (optional `MESH_CLI_AGENT_NAME=`). Doctor: `mesh-node doctor --data-dir … --check-cli-agent`.

**mesh-client footgun:** the D0 owned-caller gate compares `sender` to the **node's** identity. `mesh-client` signs with its own identity, so even on loopback you need `--allow-cli-agent-public` for client→node chat. Non-loopback binds still refuse to start without that flag.

ACPX 0.5+ argv (global flags first): `acpx --format json --deny-all --json-strict [--timeout N] <agent> exec -f -` with the prompt on stdin. The adapter parses both mesh-simplified NDJSON (`text`/`done`/`error`) and current ACPX JSON-RPC (`agent_message_chunk` / `stopReason`).

Per-agent auth env defaults: Claude → `ANTHROPIC_*`; Codex → `OPENAI_*`; Cursor → `CURSOR_API_KEY`. Optional related harness: [`@simpill/acp-llm-cli`](https://github.com/SkinnnyJay/acp-llm-cli) (not a mesh dependency; provider research / future in-process option).

### Pin approach

`acpx` is not listed in any `package.json` `dependencies` — it is looked up on PATH at spawn time. This avoids locking an alpha dependency into the npm workspace. For CI, `tests/bin/fake-acpx.mjs` speaks ACP JSON-RPC by default (mesh-simplified NDJSON behind `__simplified__`). Live tests run behind `MESH_CLI_AGENT_LIVE=1`.

### Why deferred → now unblocked

The three gate conditions in the T2 spec are now satisfied (see ADR 0011):
1. `toolExecuting` capability flag + per-request `PolicyDeny` gate for non-owned senders (D0)
2. Concrete operator use case confirmed
3. Research spikes closed (NDJSON types, flag denylist, tree-kill strategy, version pin approach)

### Reject / avoid (still applies)

- Do not expose this executor to anything beyond the node owner/loopback without `--allow-cli-agent-public` + an enforced trust profile, regardless of config defaults.
- Do not treat it as failover-eligible — tool-executing side effects are not replayable (spec §3, ADR 0011).
- Do not give clients a raw flag string; any client-facing hint schema must be an explicit allowlisted field set, validated against node config before touching subprocess argv.
- Do not add `acpx` to workspace `dependencies` until the API is stable; spawn by PATH instead.

### Section review (self)

- Full draft architecture, independent CEO-scope and eng-architecture review findings, and a minimal-slice recommendation live in the linked research doc — read that before reopening this section at M5.
- Related: `docs/adr/0006-executor-cancellation-abortsignal.md` settled a `Executor` interface question (AbortSignal-only cancellation) that this investigation surfaced; that decision applies to all executors, not just this one.

---

## Quick adopt matrix

| Phase | Adopt now (when coding) |
|---|---|
| **M1a** | zod, canonicalize (JCS), pino, noble/WebCrypto, vitest, fast-check, p-limit/p-queue/…, yaml (if config), memory sessions |
| **M1b+** | fastify, `@fastify/sse`, commander, chalk (apps), better-sqlite3, kysely |
| **M1 (band)** | zod, pino, fastify, `@fastify/sse`, commander, noble curves/hashes, yaml, vitest, fast-check, p-limit, p-queue, p-map, p-retry, p-timeout, chalk (apps), better-sqlite3, kysely, canonicalize |
| **M3** | mDNS discovery adapter |
| **M5+ / shipped optional** | acpx via `adapters/executor-cli-agent` (PATH lookup; owned-caller / `--allow-cli-agent-public`; not a `PolicyEngine`) |
| **M6** | sigstore verify + CI Cosign/SLSA |
| **M7+** | libp2p stack + GossipSub; `nostr-tools@2.24.1` discovery (adapter only, off by default) |
| **Phase C1 (shipped)** | `@opentelemetry/api` (in `@mesh/observability`); SDK app-edge only (mesh-node, mesh-client when `MESH_OTEL_ENDPOINT` set) |
| **Never in core** | zustand, chalk, fastify types, nostr, libp2p, `@opentelemetry/sdk-*` |
| **Reject** | `p-concurrency`, `p-schedule` (missing), dual ORM |

---

## Document quality rating (after)

Same rubric as before, after library research + red-team fixes.

| Dimension | Before | After | Notes |
|---|---|---|---|
| Goal clarity | 9 | 9 | Unchanged — already strong |
| Surface consistency | 7 | 9 | Dual binaries aligned across GOAL/SETUP/README/spec |
| Zero-trust mapping | 6 | 9 | Lib↔port bindings + never-required Nostr/libp2p |
| Decentralization adapters | 5 | 9 | Discovery/transport phased with concrete candidates |
| Library inventory | 3 | 9 | 16 researched sections + adopt matrix |
| Interface discipline | 7 | 9 | Ports named per lib; core exclusion list |
| Cross-doc consistency | 6 | 9 | Spec §7, README, CLAUDE, SETUP cross-linked |
| M1 actionability | 7 | 9 | Clear M1 adopt list + rejects |
| **Overall** | **6.3** | **9.0** | +2.7 |

Remaining gaps (intentional): pinned lockfile versions at bootstrap; mDNS winner after macOS spike; canonical encode ADR. Nostr event kinds are settled in [ADR 0009](adr/0009-nostr-discovery.md).

---

## 19. Biome

| Field | Value |
|---|---|
| Phase | **App-UI → adopted 2026-11-04** |
| Decision | **Adopted, one rule** — bans `useEffect`; formatter and every other rule off |
| Package | `@biomejs/biome@2.5.15` (root devDependency, exact pin) |
| Port | none — a lint gate, not a runtime dependency |
| ADR | [`docs/adr/0023-biome-bans-useeffect.md`](adr/0023-biome-bans-useeffect.md) |

`biome.json` turns on `noRestrictedImports` for `useEffect` from `react`, and
`biome/no-use-effect.grit` bans the name in any position, which covers the
member, destructured and computed forms the import rule cannot see. It runs as
part of `npm run lint`, and `tests/no-use-effect.test.ts` fails if either half
is loosened.

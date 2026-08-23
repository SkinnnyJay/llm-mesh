# LLM Mesh

Local-first, zero-trust **decentralized AI compute mesh**: discover owned nodes, admit work under local policy, route inference, stream results, and recover sessions — **with no required central service**.

> **North star:** Start a streamed chat on one owned node. Kill that node. Another owned peer rehydrates a signed portable checkpoint and continues the same session — no duplicated acknowledged tokens, policy unchanged.

## Status

**Milestone 5 complete (POC), plus authorization — private work stays off public nodes, and a node decides who may spend it.** Peers carry a trust profile, prompts carry a sensitivity, and a gateway refuses to forward private work to a public peer instead of leaking it or silently running it locally. Milestone 4's north-star demo still runs: a client chats on node B, B is killed, and a fresh node A rehydrates B's signed portable checkpoint and continues the same session. The three-node shape is gated too: a client that only knows gateway **N1** keeps the same conversation after worker **N3** dies, because N1 installs N3's cached checkpoint on **N2** and routes the next turn there. `npm test` passes **1,245 tests** (28 skipped: live Ollama, live multicast, live Nostr, Docker multi-host, NAT live, and env-gated live cli-agent) across protocol, identity, sessions, node-core, placement, trust, authorization, checkpoints, transport (HTTP/TLS/libp2p), discovery, attestation, profiles, CLI, observability, inspector, mesh-lab, executor-ollama/cli-agent, and resilience evals.

Since M5, admission also answers *who may run work here at all*: root-signed [capability grants](docs/adr/0014-fleet-capability-grants.md) with scoped, expiring credentials, a per-sender concurrency cap, and [proof of who delivered a checkpoint](docs/adr/0015-checkpoint-push-proof.md). All three are off by default — `mesh-node doctor` reports which of them a node has turned on.

**M6a complete (supply-chain attestation).** `mesh-node doctor --require-manifest <path> --dist <file>` verifies Ed25519 release manifests against dist bytes at runtime. CI runs all three layers — `@mesh/attest` verification on every push and PR, Cosign keyless on published releases, and `actions/attest-build-provenance` for best-effort SLSA provenance (CI-only; see ADR 0003). `npm run verify` is the equivalent local gate. See [.github/workflows](.github/workflows).

**M6c complete (public node profiles).** A node serves a signed self-description at `GET /v1/profile`, and `mesh-client profile --url <node>` fetches it, re-derives the node id from the signing key, checks expiry, and prints a summary — or exits non-zero on a tampered or stale profile. Hardware-rooted attestation stays reserved (ADR 0004).

**M7 slice complete (libp2p is operator-usable).** A gateway now runs real work over libp2p: a client speaks plain HTTP to the gateway, the gateway dials workers by multiaddr, and a killed worker's signed checkpoint travels to its replacement over libp2p — gated end to end in [`tests/e2e/m7-libp2p-gate.test.ts`](tests/e2e/m7-libp2p-gate.test.ts) and runnable via [`scripts/demo-libp2p-mesh.sh`](scripts/demo-libp2p-mesh.sh). `--allowed-peer` pins which peers a node will dial or accept (ADR 0005), `--autonat` / `--dcutr` add AutoNAT reachability probes and DCUtR hole punching on top of circuit-relay v2 (ADR 0007), and `--dht` adds Kademlia peer routing so a node can reach a peer it was never configured with (ADR 0008). `--nostr` / `--nostr-peers` add optional discovery over Nostr relays you supply, so two nodes on different networks can find each other without a registry (ADR 0009). **Not** production P2P: the DHT needs bootstrap peers you supply and is gated on loopback only, relay discovery is gated against an in-memory relay rather than the real ones, and the NAT services are tested where there is no NAT to traverse — see [§Production P2P](#production-p2p-m7).

| Doc | What |
|---|---|
| [docs/GOAL.md](docs/GOAL.md) | One-sentence goal + success criteria |
| [docs/SETUP.md](docs/SETUP.md) | Monorepo bootstrap & current repo state |
| [docs/LIBRARIES.md](docs/LIBRARIES.md) | Phased libs, ports, adopt/defer (Zod, p-*, Nostr, libp2p, …) |
| [CLAUDE.md](CLAUDE.md) | Agent / contributor operating manual |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to set up, what makes a good change, how to test |
| [SECURITY.md](SECURITY.md) | Threat model scope and how to report privately |
| [LICENSE](LICENSE) | Apache License 2.0 |
| [Design spec](docs/specs/2026-07-25-llm-mesh-design.md) | Locked architecture & roadmap |
| [M1a plan](docs/plans/2026-07-25-m1a-in-process-harness.md) | In-process harness implementation plan (complete) |
| [M1b plan](docs/plans/2026-07-26-m1b-http-ping-pong.md) | HTTP PING/PONG POC implementation plan (complete) |
| [M1d plan](docs/plans/2026-07-26-m1d-ollama-executor.md) | Ollama executor adapter implementation plan (complete) |
| [M3 plan](docs/plans/2026-07-26-m3-static-two-node.md) | Static two-node placement implementation plan (complete) |
| [M4 plan](docs/plans/2026-07-26-m4-failover.md) | Kill-node checkpoint failover implementation plan (complete) |
| [M5 plan](docs/plans/2026-07-26-m5-trust-policy.md) | Trust profiles & private work placement plan (complete) |
| [Research](docs/research/research-02.md) | Full thesis, TDD backlog, threat model |

## What it is

| Piece | Role |
|---|---|
| Protocol | Identity, handshake, capabilities, execution, streams, checkpoints |
| `mesh-node` | Node daemon CLI — admit, execute, checkpoint |
| `mesh-client` | Client CLI — chat, sessions, inspect |
| `@mesh/sdk` | Thin client library — chat, ping, failover (no CLI) |
| Shared packages | Protocol, domain, identity, sessions, node-core, client-core, testing |
| Pluggable ports | Executor, transport, discovery, identity, session store, attestation |

**First path:** fake executor → signed stream → SQLite → Ollama → two-node LAN → kill-and-failover.  
**HTTP/SSE is a middle stop** to prove the protocol; later transport is libp2p/P2P. Goal stays decentralized (no required central service).

## What it is not (yet)

Distributed tensor parallelism · blockchain / tokens · global consensus · trustless confidential inference · required libp2p/Nostr/registry · marketplace · dashboard.

## Design stance

- **No required central service** — static peers + direct links always work  
- **Claims ≠ facts** — self-report, observation, crypto proof, and attestation stay separate  
- **Trust is local** — allow/deny lists win; bundles are advice  
- **Policy before plaintext** — never send prompts until admit passes  
- **KISS at the edge** — HTTP/SSE, SQLite, Ollama; strict at wire and trust boundaries  
- **Harness-first → CLI delight → protocol fortress**

## Intended layout

```text
apps/mesh-node          apps/mesh-client          apps/mesh-inspector
devtools/mesh-lab       # opt-in Mesh Lab (MESH_LAB=1; not in default build)
packages/               protocol · domain · identity · sessions
                        node-core · client-core · testing · attest · sdk
                        logging · observability
adapters/               transport-http · transport-libp2p · session-sqlite
                        discovery-mdns · discovery-nostr
                        executor-ollama · executor-cli-agent
docs/                   goal, setup, research, ADRs, specs
```

Thin packages first. Extract only for a second impl, security boundary, or cycle break.

## Prerequisites

- Node.js ≥ 20.19.3  
- npm (workspaces)  
- Ollama (optional until M1d; tests use a fake executor)

## Quick start

```bash
npm install
npm run build         # topo packages (scripts/build.sh); MESH_LAB_BUILD=1 also builds mesh-lab
npm test              # 1,245 tests (28 skipped: live Ollama/mDNS/Nostr/cli-agent, Docker multi-host, NAT)
npm run verify        # clean → npm ci → build → typecheck → test → attest + CLI smoke
npm run typecheck
```

## Automated demo (recommended)

The easiest way to see the full demo is the included script.  
It runs every milestone phase and cleans up all PIDs on exit.

```bash
./scripts/demo-local-mesh.sh
```

It binds fixed ports from 8787 up and refuses to start if any are taken. Shift
the whole block if something else on the machine already owns one:

```bash
MESH_DEMO_PORT_BASE=9200 ./scripts/demo-local-mesh.sh
```

Output is divided into four clearly labelled phases:

```
=== Phase 1: two-node route (M3) ===        # client→A, A routes to B, B executes
=== Phase 2: kill-node failover (M4) ===    # chat on B, kill B, rehydrate onto C
=== Phase 3: three-node failover (N3→N2) === # client→N1 only; kill N3; N2 answers
=== Phase 4: markdown audit logs ===        # .logs/<process>.md, no prompt text
```

Phase 4 leaves a readable per-process audit trail in `.logs/`; see [Audit logs](#audit-logs).

The same story over libp2p instead of HTTP — including a worker with no HTTP listener and a peer allowlist — is a second script:

```bash
./scripts/demo-libp2p-mesh.sh
```

### Chaos / evals (timed kill + revive)

Timed scenarios **C1–C7** (happy path, kill N3→N2 hand-over, revive N3, both workers dead, kill gateway, client `--fallback-url`, private deny vs public peer):

```bash
./scripts/chaos-local-mesh.sh          # fake executor; writes .logs/chaos/report.md
npm run test:evals                     # same scenarios as a Vitest project
MESH_CHAOS_PORT_BASE=9500 ./scripts/chaos-local-mesh.sh   # if 9877+ is taken
```

Optional live Claude (requires `acpx` on PATH + **`claude auth login`** — `claude auth status` must show `loggedIn: true`):

```bash
claude auth login                      # if not logged in
MESH_CHAOS_EXECUTOR=cli-agent MESH_CLI_AGENT_NAME=claude ./scripts/chaos-local-mesh.sh
MESH_CLI_AGENT_LIVE=1 MESH_CLI_AGENT_NAME=claude npm run test:evals
```

The cli-agent executor uses `acpx --auth-policy fail` so a missing/expired OAuth session returns `EXECUTOR_UNAVAILABLE: Authentication required (run: claude auth login)` instead of hanging until timeout.

Tunables: `MESH_CHAOS_KILL_DELAY_MS` (default 500), `MESH_CHAOS_REVIVE_DELAY_MS` (default 1000). Cli-agent transcript hand-over is measured; tool-state failover remains unsupported (ADR 0011).

## Manual terminal steps

### Single node

```bash
# Terminal 1 — node with fake executor (default; echoes prompt back)
npm run mesh-node -- start --port 8787

# Terminal 2 — signed PING/PONG
npm run mesh-client -- ping --url http://127.0.0.1:8787
# → PONG!

# Terminal 2 — chat (session-id printed to stderr; reuse with --session-id)
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"
# stderr: sessionId=session_<uuid>
# stdout: hello world

# Terminal 2 — continue the same session
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "next turn" \
  --session-id session_<uuid>
```

### Two-node mesh (M3)

```bash
# Terminal 1 — worker B (executes, owns the session)
npm run mesh-node -- start --port 8788 --data-dir ./.mesh-b

# Terminal 2 — gateway A (routes to B; --peer is repeatable)
npm run mesh-node -- start --port 8787 --data-dir ./.mesh-a --peer http://127.0.0.1:8788

# Terminal 3 — chat via A; B does the work
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello" \
  --session-id my-session
```

### Kill-node failover (M4)

```bash
# Step 1: chat on B with a fixed session-id
npm run mesh-client -- chat --url http://127.0.0.1:8788 --message "hello" \
  --session-id my-session

# Step 2: save B's checkpoint before killing it
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session \
  --out /tmp/checkpoint.json

# Step 3: kill B
# (Ctrl-C the mesh-node process, or: kill <pid>)

# Step 4: start a replacement node C
npm run mesh-node -- start --port 8789 --data-dir ./.mesh-c

# Step 5: failover — rehydrate onto C and continue
npm run mesh-client -- failover \
  --checkpoint /tmp/checkpoint.json \
  --to http://127.0.0.1:8789 \
  --session-id my-session \
  --message "continued after kill"

# OR: fetch+rehydrate+chat in one shot when B is still alive
npm run mesh-client -- failover \
  --from http://127.0.0.1:8788 \
  --to http://127.0.0.1:8789 \
  --session-id my-session \
  --message "continued"
```

### Checkpoint inspection

```bash
# Print checkpoint JSON to stdout
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session

# Save to file
npm run mesh-client -- checkpoint get \
  --url http://127.0.0.1:8788 --session-id my-session --out /tmp/cp.json

# Push a saved checkpoint to a new node
npm run mesh-client -- checkpoint rehydrate \
  --url http://127.0.0.1:8789 --file /tmp/cp.json
```

### Ollama executor

```bash
# Requires Ollama running locally
npm run mesh-node -- start --port 8787 --executor ollama
npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello"
```

### Trust profiles (M5)

```bash
# Public peer — never receives private work
npm run mesh-node -- start --port 8787 --data-dir ./.mesh-a \
  --public-peer http://127.0.0.1:8788

npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "hello world"
# → hello world  (routed to public peer)

npm run mesh-client -- chat --url http://127.0.0.1:8787 --message "our api key" --private
# → mesh-client: node rejected the request: POLICY_DENY
```

### Other flags worth knowing

| Flag | What it does |
|---|---|
| `mesh-node start --mdns` | Advertises this node on `_mesh-node._tcp`; `--mdns-host <ip>` picks the LAN IP to publish |
| `mesh-node start --mdns-peers` | Browses mDNS once after binding and adds what it finds as **public** peers — a multicast advertisement is an unauthenticated claim, so discovered nodes take normal work but never private work. Promote one with `--peer` |
| `mesh-node discover` | Lists nodes advertising on the LAN without starting one |
| `mesh-node start --nostr --nostr-relay <wss://…>` | Publishes a signed announcement to relays you supply (repeatable, or `MESH_NOSTR_RELAYS`). Off by default; refuses to start without a relay, since there is no default relay set ([ADR 0009](docs/adr/0009-nostr-discovery.md)) |
| `mesh-node start --nostr-peers --nostr-relay <wss://…>` | Reads those relays once after binding and adds verified announcements as **public** peers. An announcement whose node id does not re-derive from the key that signed it is dropped |
| `mesh-node start --transport http\|libp2p\|both` | Adds a tcp+noise libp2p listener; `--relay` / `--relay-server` opt into circuit-relay v2 |
| `mesh-node start --relay-peer <multiaddr>` | Reserves a slot on that relay so peers who cannot reach this node's own address reach it at `<relay>/p2p-circuit` (repeatable, needs `--relay`). The direct address stays; a relayed link is capped by the relay ([ADR 0010](docs/adr/0010-m7-multihost-proof.md)) |
| `mesh-node start --libp2p-port <port> --announce <multiaddr>` | Pins the libp2p port and advertises a different address than the bound one — a DNS name, or the public side of a port mapping. libp2p only |
| `mesh-node start --autonat --dcutr` | AutoNAT reachability probes and DCUtR hole punching (or `MESH_AUTONAT=1` / `MESH_DCUTR=1`). Off by default; libp2p only; loopback-tested only ([ADR 0007](docs/adr/0007-nat-traversal-autonat-dcutr.md)) |
| `mesh-node start --dht [--bootstrap <multiaddr>]` | Kademlia peer routing: resolve a peer id you were never configured with (or `MESH_DHT=1` / `MESH_BOOTSTRAP_PEERS`). Off by default; libp2p only; needs at least one reachable bootstrap peer, which you supply ([ADR 0008](docs/adr/0008-kad-dht-peer-routing.md)) |
| `mesh-node start --allowed-peer <multiaddr-or-peerId>` | Only these libp2p peers may be dialed or accepted (repeatable, or `MESH_ALLOWED_PEERS`). Empty means open, as before; setting it without a libp2p listener is a startup error |
| `mesh-node start --tls-cert --tls-key` | Serves HTTPS; a non-loopback bind needs either TLS or the explicit `--insecure` dev flag |
| `mesh-node stats --url <node>` | nodeId, uptime, base url, session count, peer count, transport (`--json` for raw) |
| `mesh-node doctor --data-dir <dir> --require-manifest <file> [--dist <file>]` | Signature-only manifest check; with `--dist`, also verifies dist SHA-256 matches |
| `mesh-node doctor --require-attestation` | Fails unless this node can issue **and** verify its own signed software evidence; without the flag the same check is advisory (`ok attest software platform=… nodeVersion=…`). A running node serves that evidence at `GET /v1/attestation` |
| `mesh-node start --allowed-issuer <nodeId>` | Only these node ids may rehydrate a session here (repeatable). Unset means any valid signature is accepted, which `doctor` warns about |
| `mesh-node start --require-allowed-issuers` | Refuses to start with that door open; also `MESH_REQUIRE_CHECKPOINT_ISSUERS=1`. A non-loopback bind refuses anyway unless an issuer is named or `--allow-open-rehydrate` is passed |
| `mesh-node start --checkpoint-token <token>` | Shared secret required to export a session checkpoint (`Authorization: Bearer <token>`, or the `auth` field over libp2p), and presented when pulling a peer's. Also `MESH_CHECKPOINT_TOKEN` |
| `mesh-node start --allow-open-checkpoints` | Serves checkpoints to anyone while bound beyond loopback. Dev escape hatch; without it a token-less non-loopback node refuses to export |
| `mesh-client ping --url <node> --json` | Prints `{ ok, text, rttMs, nodeId }` instead of just `PONG!` |
| `mesh-client profile --url <node> [--json]` | Fetches and verifies the node's signed public profile; exits non-zero on a bad signature, a relabelled node id, or an expired profile |
| `mesh-client chat --fallback-url <node> --state-dir <dir>` | Client-side auto-failover: caches the signed checkpoint per session and rehydrates a fallback when the primary is unreachable (repeat `--fallback-url` for more). A node that *refuses* the work stops the attempt — only `EXECUTOR_UNAVAILABLE` moves on |
| `mesh-client --checkpoint-token <token>` | Presented by `chat`, `checkpoint get`, and `failover --from` to a node that guards its export. Also `MESH_CHECKPOINT_TOKEN` |
| `mesh-client failover --private` | Keeps the continued turn private, so migrating a session cannot quietly downgrade its sensitivity |

### YAML config (optional)

Durable operator settings can live in `./mesh-node.yaml` / `./mesh-client.yaml` (or `.yml`), or a path passed as `--config`. Examples: [`apps/mesh-node/examples/mesh-node.example.yaml`](apps/mesh-node/examples/mesh-node.example.yaml), [`apps/mesh-client/examples/mesh-client.example.yaml`](apps/mesh-client/examples/mesh-client.example.yaml).

Precedence (highest wins):

1. Explicit CLI flags (argv-sourced only — Commander defaults do not count)
2. `MESH_*` keys **actually present** in the environment (after cwd `.env` load)
3. YAML config file
4. Built-in defaults

`checkpointToken` and unsafe doors (`insecure`, `allowOpenRehydrate`, `allowOpenCheckpoints`) are **not** file-configurable — use env and/or argv. Files are never required; static `--peer` still works alone.

### Environment defaults

Both CLIs read `.env` from the working directory at startup. Copy [`.env.example`](.env.example) and edit it; real environment variables win over the file when present, and explicit CLI flags win over both.

| Variable | Used by | Default |
|---|---|---|
| `MESH_NODE_HOST` / `MESH_NODE_PORT` | `mesh-node start` | `127.0.0.1` / `8787` |
| `MESH_DATA_DIR` | `mesh-node start` | `./.mesh-data` |
| `MESH_OLLAMA_URL` / `MESH_OLLAMA_MODEL` | `mesh-node start --executor ollama` | `http://127.0.0.1:11434` / `llama3.2` (override with `--ollama-url` / `--model`) |
| `MESH_ALLOWED_ISSUERS` / `MESH_REQUIRE_CHECKPOINT_ISSUERS` | `mesh-node start`, `mesh-node doctor` | empty (any signed checkpoint accepted on loopback; a non-loopback bind refuses to start) / `0` |
| `MESH_CHECKPOINT_TOKEN` | `mesh-node start`, `mesh-client` | unset (export open on loopback, refused beyond it) |
| `MESH_ALLOWED_PEERS` | `mesh-node start --transport libp2p\|both` | empty (any peer may connect) |
| `MESH_AUTONAT` / `MESH_DCUTR` | `mesh-node start --transport libp2p\|both` | `0` / `0` (set to `1` to enable) |
| `MESH_DHT` / `MESH_BOOTSTRAP_PEERS` | `mesh-node start --transport libp2p\|both` | `0` / empty (falls back to the libp2p `--peer` addresses) |
| `MESH_NOSTR_RELAYS` | `mesh-node start --nostr` / `--nostr-peers` | empty — no default relay set; either flag without one refuses to start |
| `MESH_NODE_URL` | `mesh-client --url` | none (flag required) |
| `MESH_LOG_DIR` / `MESH_LOG_NAME` / `MESH_LOG_LEVEL` | both | off / `mesh-node`\|`mesh-client` / `info` |

### Audit logs

File logging is **off** until you name a directory. When you do, each process appends markdown to `<log-dir>/<log-name>.md` — one file per process, nothing mirrored to the terminal, so CLI output stays human-readable.

```bash
mesh-node start --port 8787 --data-dir ./.mesh-data --log-dir .logs --log-name node-a
mesh-client chat --url http://127.0.0.1:8787 --message hi --log-dir .logs --log-name client-1
```

```markdown
## 2026-07-26T22:19:03.451Z  INFO  peer.forward
- component: mesh-node
- nodeId: node_abc
- requestId: req_…
- sessionId: demo-session-n3
- peer: http://127.0.0.1:8790
- trustProfile: owned
```

Entries are content-free by design: events, ids, peer urls, and error codes only. Prompts, model output, secrets, private keys, and raw checkpoints never reach a log at any level — [`tests/e2e/logging-gate.test.ts`](tests/e2e/logging-gate.test.ts) enforces that.

Levels (`--log-level error|warn|info|debug`, default `info`) are independent of whether the sink is on. `debug` adds `peer.skip`, which shows why a candidate peer was passed over.

Emitted events: `node.started`, `node.stopped`, `request.admitted`, `request.denied`, `peer.forward`, `peer.skip`, `peer.unavailable`, `checkpoint.cached`, `checkpoint.handover`, `checkpoint.rehydrated`, `client.request`, `client.failover`, `client.rejected`.

## Kill-node failover (M4)

A session lives in a **signed portable checkpoint**, not in the node that produced it. After each turn the executing node signs `{ sessionId, version, policyDigest, recentMessages, issuerNodeId, issuerPublicKey }` with its Ed25519 identity and serves it at `GET /v1/sessions/:sessionId/checkpoint`. Any other owned node accepts it at `POST /v1/sessions/rehydrate`.

**The export is not public.** A checkpoint carries the transcript, so the route follows the node's reach: open on loopback, gated by `--checkpoint-token` / `MESH_CHECKPOINT_TOKEN` when one is set, and refused (`403 POLICY_DENY`) on a non-loopback bind that set neither — `--allow-open-checkpoints` reopens it for a demo. With a token set, a caller without it gets `401 POLICY_DENY` and the node is never asked for the session. The libp2p path enforces the same decision over `/mesh/1/checkpoint/get`, since a Noise-encrypted link authorizes nobody. Gateways and `mesh-client` present the token when pulling a peer's checkpoint.

The receiving node re-derives the issuer's node id from the embedded public key and verifies the signature over canonical JSON, so a tampered transcript is refused with `INVALID_SIGNATURE`. If it already holds that session under a different `policyDigest` it refuses with `POLICY_DENY` — **failover never renegotiates policy** — and a checkpoint older than local state is a no-op rather than a rollback.

A session's stored digest only ever tightens: a turn signed `sensitivity: "private"` writes its own digest, and a later normal turn leaves that stricter digest in place. A session opened private therefore stays private on disk and keeps accepting its own checkpoints, while placement still evaluates each turn under that turn's effective policy.

The narrative, end to end ([`tests/e2e/m4-gate.test.ts`](tests/e2e/m4-gate.test.ts)):

1. Client chats `hello world` on node **B**, which executes, persists, and signs checkpoint v1.
2. Client pulls the checkpoint (`fetchCheckpoint`) and keeps it in its journal next to the last acked sequence.
3. **B dies.** Further chats to B fail.
4. Client starts/dials node **A** with an empty data dir and posts the checkpoint (`rehydrate`).
5. Client chats `next turn` on A with the same `sessionId`. A answers, persists v2, and signs its own checkpoint.
6. A's session reads `hello world` → `next turn` — every acknowledged turn appears exactly once and `policyDigest` is byte-identical to B's.

Replay memory (consumed messages) travels with the checkpoint, so the client does not need to re-send already-acknowledged turns.

**What continues, exactly.** A checkpoint carries the transcript, not model state. The replacement node re-sends the session's recent window to the model as chat history, so facts stated before the kill stay answerable under an unchanged `policyDigest` — semantic continuity, not bit-identical continuation. There is no KV-cache migration: no cache, no sampler state, and anything that has aged out of the recent window is gone. Proven against a real model in [`tests/e2e/ollama-continuity-gate.test.ts`](tests/e2e/ollama-continuity-gate.test.ts) (`MESH_OLLAMA_LIVE=1`, skipped when Ollama is down); the reasoning is in [`docs/research/research-03-continuation.md`](docs/research/research-03-continuation.md).

### Three-node failover (N1 + N2 + N3)

The layout an operator actually runs: a client only ever dials the gateway **N1**, which is started with `--peer N3 --peer N2`. The first turn goes to N3, and N1 remembers N3 as this session's preferred peer and caches the signed checkpoint N3 exported. When N3 dies, N1's health probe skips it, installs that cached checkpoint on N2, and the next turn is answered by N2 continuing the same transcript — the client never changes its URL.

```bash
mesh-node start --port 8790 --data-dir ./.mesh-n2                       # worker N2
mesh-node start --port 8791 --data-dir ./.mesh-n3                       # worker N3
mesh-node start --port 8787 --data-dir ./.mesh-n1 \
  --peer http://127.0.0.1:8791 --peer http://127.0.0.1:8790             # gateway N1
```

Two failover paths, both in [`tests/e2e/n3-failover-gate.test.ts`](tests/e2e/n3-failover-gate.test.ts) and in Phase 3 of the demo script:

| Path | What survives | What it costs |
|---|---|---|
| **Gateway hand-over** — client keeps dialing N1 | Both: N1 pushes N3's cached checkpoint to N2 before forwarding, so N2 continues the full transcript and N3's acknowledged turn is not replayed | N1 holds the checkpoint (not the prompts it forwards), and only hands it to a peer this turn's policy already admits |
| **Client failover** — `chat --url N3 --fallback-url N2 --state-dir …` | Both: the client rehydrates N2 from N3's cached signed checkpoint, so N2 continues the full transcript | Requires the client to know both worker URLs |

Two failure modes are gated too: when every worker is dead the node answers `EXECUTOR_UNAVAILABLE` instead of hanging, and private work whose only *owned* worker died fails rather than falling back to a surviving public peer.

## Private work placement (M5)

Two knobs decide where a prompt may run, and both are evaluated **before any prompt bytes leave the admitting node**:

| Knob | Where | Values |
|---|---|---|
| `trustProfile` | per peer, on the node — `--peer` (owned) or `--public-peer` | `owned` (default) · `public` |
| `sensitivity` | per prompt, in the signed `DataPolicy` — `mesh-client chat --private` | `normal` (default) · `private` |

Placement ([`packages/node-core/src/placement.ts`](packages/node-core/src/placement.ts)) resolves them in one pass: `localOnly` work always executes on the admitting node; private work only considers owned peers; normal work considers every peer. When peers are configured but none are eligible, the node answers `POLICY_DENY` and never dials — **it does not fall back to local execution**, because silently ignoring the operator's routing intent is the wrong kind of surprise. With no peers at all, private work simply runs locally.

`sensitivity` is part of the signed policy, so it is covered by `policyDigest` and cannot be stripped in flight; a node verifies both the signature and the digest over the envelope exactly as it arrived, and only then applies the parsed defaults.

A node may also pin `allowedCheckpointIssuers` (`--allowed-issuer <nodeId>`, repeatable, or `MESH_ALLOWED_ISSUERS`), refusing to rehydrate a session from any node id outside that list even when the checkpoint signature verifies. **The list is empty by default**, so a first run and the local demo work without ceremony — but then `POST /v1/sessions/rehydrate` will take session state from any node whose signature checks out. On loopback that only exposes the machine to itself; **a non-loopback bind refuses to start** until issuers are named or `--allow-open-rehydrate` says the risk is accepted. `mesh-node doctor` reports an empty list as `warn issuers`, and `--require-allowed-issuers` (or `MESH_REQUIRE_CHECKPOINT_ISSUERS=1`) turns the same refusal on for loopback too.

## Who may spend a node (capability grants)

Trust profiles decide *where* a prompt may run. Grants decide *who may run one here at all* —
a question admission never asked before, so on any reachable bind address a stranger who could
produce a well-formed signed envelope got inference. See
[ADR 0014](docs/adr/0014-fleet-capability-grants.md).

A grant is a root-signed, scoped, expiring credential. It rides **inside** the signed envelope,
so it cannot be stripped in flight, and it names the public key that must have signed that
envelope, so one lifted off someone else's request is inert. Verification is offline: no lookup,
no round trip, and no issuer that has to be running.

```bash
# once per fleet — the private key never leaves this machine
mesh-node grant root  --root-key ./fleet-root.json      # prints the public key

# once per principal, offline; renew with a cron and a file copy
mesh-node grant issue --root-key ./fleet-root.json \
  --subject <client public key> --executors ollama > worker.grant.json

mesh-node start  --grant-root <that public key>
mesh-client chat --url http://127.0.0.1:8787 --state-dir ./.mesh-client \
  --message "hi" --grant ./worker.grant.json
```

**Off by default.** With no `--grant-root`, admission behaves exactly as it did before. Set one
and every sender but the node itself must present a grant — `mesh-node doctor` reports which of
the two a node is in, and checks a grant file for you with `--grant-file`.

| Knob | Effect |
|---|---|
| `--grant-root <hex>` | Trust grants signed by this fleet root (repeatable). Also `MESH_GRANT_ROOTS` |
| `--deny-sender <nodeId>` | Refuse a sender outright, ahead of any grant. Also `MESH_DENIED_SENDERS` |
| `--max-concurrent-per-sender <n>` | Requests one sender may hold at once (default 8, `0` disables) |
| `mesh-client --grant <path>` | Present a grant; requires `--state-dir`. Also `MESH_GRANT` |

Scopes name executor kinds. `"*"` means any kind that is **not** tool-executing — `cli-agent`
has to be named literally, so a wildcard issued today can never reach a shell-capable executor
added tomorrow. That replaces `--allow-cli-agent-public`, which opened that door for every
sender at once.

**Revocation is expiry** (7 days by default, `MESH_GRANT_TTL_SECONDS`). There is deliberately no
revocation feed and no issuing service, because either would be the central dependency this
project refuses. A node warns while a grant is in its final fifth so a lapse is not a surprise,
and `--deny-sender` is the immediate cutoff for a stolen key — it beats any valid grant and
applies whether or not grants are switched on.

**What a grant is not:** it says nothing about honesty, capability, or what a node does with a
prompt once admitted. Compromise of the fleet root is total until every node's roots are edited,
and a stolen principal key is usable until its grant expires or the operator denies it.

### Before you bind beyond loopback

Everything below is a startup refusal or a locked door now — none of it is advice you can forget:

| Exposure | What the node does | How to open it deliberately |
|---|---|---|
| Cleartext non-loopback bind | Refuses to start | `--tls-cert`+`--tls-key`, or `--insecure` for a dev LAN |
| Rehydrate open to any signer | Refuses to start | `--allowed-issuer <nodeId>` / `MESH_ALLOWED_ISSUERS`, or `--allow-open-rehydrate` |
| Checkpoint export | Refuses to export (`403`) | `--checkpoint-token` / `MESH_CHECKPOINT_TOKEN` (shared by peers and clients), or `--allow-open-checkpoints` |
| libp2p connection layer | Open unless pinned | `--allowed-peer <peerId>` / `MESH_ALLOWED_PEERS` (ADR 0005) |

Loopback is unchanged: no token, no allowlist, no ceremony — the quickstart and both demo scripts still run as written.

A denial is a decision, not an outage, so the client will not shop it around: `chat --fallback-url` and `failover` both stop on `POLICY_DENY` rather than retrying the same prompt on a node the first one refused to use. Only `EXECUTOR_UNAVAILABLE` and a dead connection move on to the next URL. Trust is also never inferred from discovery — peers found over mDNS join as `public`, because anyone on the LAN can publish a record.

A prompt that *looks* like a secret (`sk-…` keys, `api_key=…`, `Bearer …`, a PEM private key block) is treated as private even when the client forgot `--private`: `mesh-client` signs it with `sensitivity: "private"` so `policyDigest` matches placement, and every node upgrades placement the same way for non-client callers. Sessions that ever carried private or secret-like content never hand their transcript to a public peer on failover — treat the heuristic as a seatbelt, not a DLP product.

Evidence, end to end ([`tests/e2e/m5-gate.test.ts`](tests/e2e/m5-gate.test.ts)): a gateway whose only peer is public denies a private chat and neither node persists the session; the same gateway with an owned peer forwards it; and a public peer still receives normal work.

Not yet: a full policy engine, trust bundles, and org allowlists beyond the checkpoint issuer list.

## Public node profiles (M6c)

Before you trust a node with work, you need to know what it says it is — and you need that answer to survive the network between you. Every node serves a **signed profile** at `GET /v1/profile`, stamped fresh on each fetch:

```bash
mesh-client profile --url http://127.0.0.1:8787
```

```text
nodeId:      node_22e66eb290f0411d9d05bc1c4319feaa
publicKey:   b246e05e58101085bf9c8782dc70627e49bbb6bd4f34151b36a7f48f75ec4c27
trust:       owned (self-declared)
executors:   fake
issuedAt:    2026-07-27T08:12:52.995Z
expiresAt:   2026-07-27T08:17:52.995Z
signature:   verified
```

`--json` prints the raw verified record instead. The client refuses to hand back anything it could not check: a tampered field is `INVALID_SIGNATURE`, a profile whose `nodeId` is not re-derivable from its `publicKey` is `INVALID_SIGNATURE`, a stale one is `EXPIRED`, and anything off-schema is `SCHEMA_INVALID` — each exits non-zero rather than printing a warning.

The profile is signed over JCS canonical bytes with the node's Ed25519 identity, the same construction as checkpoints, capability records, and release manifests, and it carries a five-minute expiry so a captured copy goes stale on its own. It contains no peer id and no dial address, so publishing over HTTP does not force a node to expose its libp2p identity. Nodes running `--gossip` already publish the equivalent claims as signed capability records on `mesh/1/capabilities`; the HTTP profile is the pull-based view of the same facts, for clients and operators who are not on the gossip mesh.

**Everything in a profile is a claim.** A verified signature proves the record came from the node that owns that key and was not altered in flight — it does not prove the node runs those executors, and `trustProfile` is the node's own posture, not your judgement of it. Trust stays local: your `--peer` / `--public-peer` decisions still decide where work may run. `mesh-node doctor` reports `ok profile <nodeId> self-signed and verified` when a node can produce and check its own profile.

## Production P2P (M7)

The libp2p transport is no longer a spike you can only reach from a unit test. A worker can run with **no HTTP listener at all** and still take real work:

```bash
# Worker — libp2p only; prints `listening /ip4/127.0.0.1/tcp/<port>/p2p/<peerId>`
mesh-node start --transport libp2p --data-dir ./.mesh-w1

# Gateway — HTTP for clients, libp2p for the mesh, pinned to that worker
mesh-node start --port 8787 --transport both --data-dir ./.mesh-gw \
  --peer /ip4/127.0.0.1/tcp/<port>/p2p/<peerId> \
  --allowed-peer <peerId>

mesh-client chat --url http://127.0.0.1:8787 --message "hello over libp2p"
```

The client never learns a multiaddr; the prompt crosses a tcp+noise stream. Add `--gossip` on libp2p nodes to publish signed, expiring capability records on `mesh/1/capabilities`, and `--relay` / `--relay-server` to opt into circuit-relay v2. A received record is only believed when its `nodeId` re-derives from the public key that signed it, so a peer cannot advertise itself under a node id you already trust. [`scripts/demo-libp2p-mesh.sh`](scripts/demo-libp2p-mesh.sh) runs the whole recipe, including killing a worker mid-session.

**Failover works over libp2p too.** The gateway pulls the executing worker's signed checkpoint over `/mesh/1/checkpoint/get` after each turn and installs it on the replacement over `/mesh/1/checkpoint/rehydrate` when the first worker dies — the same guarantee as the HTTP path (M4), on a different wire.

### Peer allowlist

`--allowed-peer <multiaddr-or-peerId>` (repeatable, or `MESH_ALLOWED_PEERS`) installs a libp2p connection gater: peers outside the list are refused **in both directions**, dialing out and accepting in. It is empty by default, so nothing changes until an operator opts in, and setting it without `--transport libp2p|both` refuses to start rather than silently doing nothing.

**It is reachability, not authorization** ([ADR 0005](docs/adr/0005-libp2p-peer-allowlist.md)). Envelope signature, replay, expiry, and policy still decide every request; an allowlisted peer gets no shortcut through admission and is not thereby `owned`. Inbound gating happens after the Noise handshake — that is when the peer id is first known — so a denied peer still costs a TCP connection: this is not a DoS defence.

### Reachable through a relay

```bash
# Relay — spends its bandwidth on other nodes' traffic, and is reached by name.
mesh-node start --transport libp2p --relay --relay-server \
  --libp2p-port 4001 --announce /dns4/relay.example/tcp/4001 --data-dir ./.mesh-relay

# Worker — keeps its own address and adds one through the relay.
mesh-node start --transport libp2p --relay \
  --relay-peer /dns4/relay.example/tcp/4001/p2p/<relay-peer-id> --data-dir ./.mesh-w1
# listening /ip4/…/tcp/<port>/p2p/<worker>                       ← direct
# listening /dns4/relay.example/…/p2p-circuit/p2p/<worker>       ← through the relay
```

`--relay` lets a node **dial** relayed addresses. `--relay-peer <multiaddr>` (repeatable, requires `--relay`) is what makes it **reachable** at one: it reserves a slot on that relay and starts listening on `<relay>/p2p-circuit`, so a peer that cannot reach the node's own address can still reach it. The node keeps its direct address; the relayed one is additional, and every address it listens on is printed at startup. `--announce <multiaddr>` (with `--libp2p-port`) tells peers to dial somewhere other than where the node binds — a DNS name, or the public side of a port mapping.

**A relayed link is capped.** Circuit-relay v2 defaults to 128 KiB and two minutes per connection, so a long generation over a relay is reset rather than truncated. Treat relaying as a way to be found, not a way to move bulk, and expect a relay you do not run to enforce its own limits. A relay carries bytes it cannot read — the link is Noise-encrypted end to end — but it does learn who is talking to whom, and the executing worker still sees the prompt in the clear (invariant 4).

### NAT traversal — AutoNAT + DCUtR (wired, unproven beyond loopback)

```bash
# Am I reachable? Ask peers to dial me back, and hole-punch relayed links.
mesh-node start --transport libp2p --autonat --dcutr --relay --data-dir ./.mesh-w1
```

`--autonat` (or `MESH_AUTONAT=1`) runs AutoNAT: peers dial this node's observed addresses back, so it learns whether it is publicly reachable instead of assuming it. `--dcutr` (or `MESH_DCUTR=1`) runs DCUtR: over an existing relayed connection the two peers exchange observed addresses and dial simultaneously, upgrading the link to direct so prompt bytes stop flowing through a third party. DCUtR only has something to upgrade when a relay is in play, so pair it with `--relay`. Either flag turns on `identify` (both services read the addresses it observes), and either without `--transport libp2p|both` refuses to start rather than doing nothing quietly. Both are **off by default** — AutoNAT means dialling other peers' addresses on their request, which is not something a loopback dev node should start doing on upgrade.

**Be clear about the evidence.** The gates in [`adapters/transport-libp2p/tests/libp2p-nat.test.ts`](adapters/transport-libp2p/tests/libp2p-nat.test.ts) prove the services are registered (the node answers `/libp2p/autonat/1.0.0` and `/libp2p/dcutr`, and answers neither by default) and that turning them on does not break a signed execute stream. They run on loopback, where every node is already directly dialable — **there is no NAT there to traverse**. A real hole punch needs two hosts behind separate routers and a reachable relay, which this POC has no way to test; symmetric NATs defeat DCUtR regardless, and AutoNAT's verdict is only as good as the peers willing to dial you back. See [ADR 0007](docs/adr/0007-nat-traversal-autonat-dcutr.md) for what is proven and what is not. The peer allowlist still gates every connection these services create.

### Peer routing — Kad-DHT (shipped, bring your own bootstrap)

```bash
# One node an operator already runs is the whole bootstrap set.
mesh-node start --transport libp2p --dht --data-dir ./.mesh-seed
mesh-node start --transport libp2p --dht --bootstrap /ip4/127.0.0.1/tcp/<seed-port>/p2p/<seed-peer-id> --data-dir ./.mesh-w1
```

`--dht` (or `MESH_DHT=1`) runs Kademlia peer routing on `/mesh/1/kad/1.0.0`, so a node can turn a peer id it was never configured with into a dialable address. `--bootstrap <multiaddr>` (repeatable, or `MESH_BOOTSTRAP_PEERS`) names the peers dialed at startup to seed the routing table; when it is unset, the libp2p addresses already passed as `--peer` are used, so operators do not repeat themselves. Off by default, and `--dht` without `--transport libp2p|both` — or `--bootstrap` without `--dht` — refuses to start rather than doing nothing quietly.

**A DHT searches a network you have already joined; it does not join one for you.** With an empty routing table every query finds nothing, and this project ships **no default bootstrap set** — no hardcoded IPFS or libp2p servers, mandatory or otherwise, because that is a required central service under a different name (invariant 1) and an eclipse position for whoever runs it. The mesh runs its own protocol id and never joins the public Amino DHT. That bootstrap dependency is gated as a test, not just described: [`tests/e2e/m7c-dht-gate.test.ts`](tests/e2e/m7c-dht-gate.test.ts) proves a third node routes to a worker nobody configured **and** that the same query finds nothing without a bootstrap peer.

What is not proven: anything about scale, churn, or hostility. Three cooperating processes on one host is not a network, and Kademlia's real problems — Sybil crowding, routing-table eclipse, record poisoning — need many nodes and an adversary to show. A DHT record is a claim about where a peer lives, never a trust signal: `--allowed-peer` still gates every connection the DHT names, and admission still decides every request. See [ADR 0008](docs/adr/0008-kad-dht-peer-routing.md).

### Optional internet discovery — Nostr relays (shipped, bring your own relay)

```bash
# Worker announces where it lives; gateway reads the same relays and adds it.
mesh-node start --port 8788 --data-dir ./.mesh-w1 \
  --nostr --nostr-relay wss://relay.example --nostr-relay wss://relay2.example

mesh-node start --port 8787 --data-dir ./.mesh-gw \
  --nostr-peers --nostr-relay wss://relay.example --nostr-relay wss://relay2.example
```

`--nostr` publishes a signed announcement — protocol, node id, one dial address, self-declared trust profile, issued-at, expiry — as a NIP-78 addressable event (kind `30078`, `d` tag `mesh/1/node`) with a NIP-40 expiration, republished before it goes stale. `--nostr-peers` reads the same relays once after binding and merges what it finds as **public** peers. `--nostr-relay <wss://…>` is repeatable (or `MESH_NOSTR_RELAYS`), both features are off by default, and either flag **without a relay refuses to start** — there is no default relay set, because a relay list this project picked for you would be a required central service (invariant 1) and a chokepoint for whoever runs it. This is the one discovery path that works for a libp2p-only node: it announces whatever address the node actually bound, http url or multiaddr.

**A relay is a pipe, not an authority.** The Nostr event's own secp256k1 signature only proves some key wrote it, so the claim inside carries an Ed25519 signature from the node's mesh identity, and a reader believes `nodeId` only after re-deriving it from the key that signed (ADR 0002). An announcement that fails that check is dropped, so **nobody can advertise a fresh address under a node id you already trust** — gated in [`tests/e2e/m7d-nostr-gate.test.ts`](tests/e2e/m7d-nostr-gate.test.ts), which also proves work runs on a peer learned only from a relay and that such a peer is still refused private work. No relay is a required dependency: every relay being down costs an announcement and a log line, not a node.

**Announcing is publishing.** A node id and a reachable address land on a stranger's disk, publicly, for as long as they choose, and the derived relay pubkey links every announcement a node makes. Nothing else goes to a relay — no prompts, outputs, models, or capacity — and the default is off for exactly this reason. Sybil and spam are unaddressed: anyone can publish a well-signed announcement for a node they control, and admission is what keeps that cheap. See [ADR 0009](docs/adr/0009-nostr-discovery.md).

### Multi-host proof (opt-in, needs Docker)

```bash
./scripts/prove-m7-multihost.sh          # build, run all four scenarios, tear down
MESH_MULTIHOST_LIVE=1 npm test           # the same, asserted as a gate
```

Loopback gates prove the wiring but cannot fail the way these features exist to prevent: when the direct address always works, "reached through the relay" and "reached" are indistinguishable. [`docker/m7-multihost/compose.yml`](docker/m7-multihost/compose.yml) puts the worker and the gateway on **two Docker networks that cannot route to each other**, bridged only by a dual-homed relay, so the direct path is impossible by kernel rule rather than by agreement. The first thing the script does is open a TCP connection from the gateway to the worker and require it to fail; if the networks turn out to be reachable it aborts, because nothing after that would mean anything.

Then, in that topology: the gateway chats over a circuit relay; over a peer id resolved through the DHT with no worker address configured; and with a worker it learned from a Nostr relay running inside the topology ([`scripts/nostr-relay-mock.mjs`](scripts/nostr-relay-mock.mjs) — no public relay, no public bootstrap peer). Each asserts the worker's own checkpoint shows it owns the session (the gateway may cache that worker-signed checkpoint for resume; it must not re-issue), and the relay-discovered peer is still refused private work. The negative runs in the same topology: the same DHT configuration with no bootstrap peer reaches nobody.

Everything is opt-in. Without `MESH_MULTIHOST_LIVE=1` or with the daemon down, `npm test` skips it and the script says the daemon is the reason. **What this does not prove:** home-router NAT, symmetric-NAT hole punching, the public internet, DHT behaviour at scale or under adversaries, and real Nostr relay rate limits or moderation. Docker bridge isolation is a routing table, not a middlebox. See [ADR 0010](docs/adr/0010-m7-multihost-proof.md).

### Still open (not shipped, not faked)

| Gap | Where it stands |
|---|---|
| DHT at scale | Kademlia routing ships and routes across isolated Docker networks. Controlled allowlist-over-DHT poison resistance is gated in unit tests. Still three cooperating nodes: no public Sybil/eclipse mitigations beyond the allowlist |
| Proven NAT traversal | Circuit relay carries work across Docker-isolated networks. AutoNAT/DCUtR remain loopback-registered; optional operator runbook at `scripts/prove-m7-nat.md` (`MESH_NAT_LIVE=1`). **Home-router NAT is still unproven** |
| WAN / internet mesh | Everything gated here runs on loopback, a LAN, or one host's Docker networks. No public bootstrap peers and no default relay set (both by design) |
| Nostr at scale or under hostility | Adapter ships; Docker multi-host + always-on N5–N7 controlled-mock hostility (rate-limit / silent-drop / dual-relay) gates fail-closed discovery. Real public relay moderation only under `MESH_NOSTR_LIVE=1` |
| Relayed throughput | Operator-tunable hop limits (`--relay-data-limit-bytes` etc.); over-budget streams reset (unit + multi-host R5). Untuned under sustained WAN load |
| Backpressure tuning | Execute path drains on `writableNeedsDrain`; inbound execute streams capped (`MAX_INBOUND_EXECUTE_STREAMS`). libp2p defaults otherwise |

## Roadmap (short)

| Band | Exit |
|---|---|
| **M1** ✓ | Signed one-node stream + SQLite + Ollama executor |
| **M3** ✓ | Static two-node — client→A, execute on B; mDNS advertise/browse available |
| **M4** ✓ | Kill execution node; session continues from a signed checkpoint (three-node N3→N2 gated) |
| **M5** ✓ | Real trust/policy — private work stays off public nodes |
| **M6a** ✓ | Supply-chain attestation — Ed25519 manifests, Cosign keyless, SLSA provenance, `doctor --dist` |
| **M6b** ✓ | Signed software attestation over HTTP; hardware roots reserved (ADR 0004) |
| **M6c** ✓ | Public node profiles — signed `GET /v1/profile`, verified by `mesh-client profile` |
| **M7** ◐ | libp2p work/failover/allowlist; relay hop limits + backpressure; Docker hostility N5–N7; NAT runbook opt-in; home NAT still unproven |
| **2a / OTel / UI / T2** ✓ | Challenge–response attestation; content-free OTel; read-only inspector; gated cli-agent executor (product overrides of prior DEFER) |

Audience ramp: **personal owned LAN → org allowlist → public later**.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first, then [CLAUDE.md](CLAUDE.md) — the operating manual that applies to humans and agents alike. Foundational choices need an ADR under `docs/adr/`. Prefer value-added tests (behavior, security, protocol, failover) over coverage theater. Core packages must not import adapters.

Suspected vulnerability? Do not open a public issue — see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Contributions are accepted under the same terms; see the [NOTICE](NOTICE) file.

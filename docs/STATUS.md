# Status

**Proof of concept.** The north-star demo runs, the protocol is signed and
durable, and authorization exists but is off by default. It is not a product:
see [what this is not yet](GOAL.md#what-this-is-not-yet).

## Milestones

| | Milestone | State |
|---|---|---|
| M1 | Signed envelopes, HTTP/SSE, SQLite sessions, Ollama executor | done |
| M2 | Wire goldens, content-free logging | done |
| M3 | Static two-node placement — a gateway routes, a worker executes | done |
| M4 | Kill a node; the session continues from a signed checkpoint | done |
| M5 | Trust profiles — private work never reaches a public node | done |
| M6 | Attestation, public node profiles | done (software only; hardware deferred) |
| M7 | libp2p, NAT traversal, DHT and relay discovery, multi-host proof | done |
| — | Capability grants, per-sender caps, checkpoint push proofs | done, off by default |
| — | Hostile traffic at volume: floods, concurrent replays, stalled sockets, per-address connection caps | done |
| — | Admin console: usage reported by executors, per-node metrics, live dashboard, agent supervisor | done, off unless `MESH_ADMIN_PASSWORD` is set |

## Evidence

`npm run verify` — clean install, build, typecheck, the full suite, and an
attestation smoke test — passes, and is the only gate that runs (see
[CONTRIBUTING](../CONTRIBUTING.md)).

- **1,627 tests** across protocol, identity, sessions, admission, placement, trust,
  authorization, checkpoints, both transports, discovery, attestation, CLIs,
  observability, the admin API and console (snapshot-tested page by page),
  and resilience and hostile-traffic evals. Tests that need a live Ollama,
  multicast, a Nostr relay, Docker, or a NAT skip by default.
- `./scripts/demo-local-mesh.sh` — the north-star demo, four phases.
- `./scripts/chaos-local-mesh.sh` — timed kill and revive, seven scenarios.
- `./scripts/prove-m7-multihost.sh` — routing across Docker networks that
  cannot see each other, five scenarios.
- Live gates, verified 2026-08-22: session continuity against `llama3.2:3b`
  (`MESH_OLLAMA_LIVE=1`), and capability grants against that same model.
- `MESH_PRESSURE_LIVE=1` — real nodes killed with SIGKILL mid-answer, checking
  that a half-delivered stream is never restarted and that SQLite still holds
  the session afterwards. Opt-in because it spawns processes and is sensitive
  to a loaded machine.

## What is not proven

Listed honestly in [SECURITY.md](../SECURITY.md) and in the ADRs that own each
gap — in particular no hardware-rooted attestation, and no proof yet
that the connection caps hold against a many-address attack. Nostr discovery is tested against a hostile in-memory relay (the M7e
gate), but not against a real relay's rate limits or auth.

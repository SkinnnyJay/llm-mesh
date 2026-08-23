# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] — 2026-08-23

### Fixed

- A failure raised after a stream had already delivered events restarted
  sequence numbering at 0. A client resumes from the highest sequence it has
  seen, so a terminal event numbered below the events preceding it is one the
  client filters away — it would be told nothing rather than told the turn
  failed. Persistence failures and mid-stream peer failures now continue the
  stream's numbering, matching what the byte-budget failure already did.

### Added

- A pressure suite that drives the mesh under concurrent load and randomised
  faults, asserting the properties the project promises — no repeated sequence
  number, a failure that is final and singular, sequence numbers that only
  advance, acknowledged work that is durable, and a transcript that never holds
  the same turn twice. It is what found the bug above.
- `MESH_PRESSURE_LIVE=1` runs the same checks against real node processes
  killed with `SIGKILL` mid-answer.

## [1.0.0] — 2026-08-22

First tagged release. The protocol, both binaries, and the north-star failover
demo are complete and verified end to end; see [docs/STATUS.md](docs/STATUS.md)
for the evidence and [docs/GOAL.md](docs/GOAL.md) for what is deliberately out
of scope.

### Added

- Signed `mesh/1` protocol — Ed25519 over RFC 8785 canonical JSON, with expiry,
  replay, and policy-digest checks ahead of execution.
- `mesh-node` and `mesh-client`, configurable by flags, environment, and YAML
  with one documented precedence order.
- Executor adapters: fake, Ollama, and an opt-in CLI agent.
- HTTP/SSE and libp2p transports, proven interchangeable by a shared contract.
- Discovery: static peers, mDNS, and optional DHT and Nostr rendezvous.
- Durable sessions on SQLite, and signed portable checkpoints that let a
  replacement node continue a conversation without replaying acknowledged turns.
- Trust profiles and prompt sensitivity, so private work never reaches a node
  you do not own.
- Authorization, all off by default: root-signed capability grants
  ([ADR 0014](docs/adr/0014-fleet-capability-grants.md)), a per-sender
  concurrency cap, and checkpoint push proofs
  ([ADR 0017](docs/adr/0017-checkpoint-push-proof.md)).
- Software attestation with challenge–response, kept advisory by design.
- Content-free structured logging and optional OpenTelemetry spans.

### Known limitations

Listed in [SECURITY.md](SECURITY.md). In short: authorization is off unless an
operator enables it, grant revocation is by expiry rather than a feed, there is
no hardware-rooted attestation, and Nostr discovery has never been tested
against a hostile relay.

[1.0.1]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.0.1
[1.0.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.0.0

# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.0.0

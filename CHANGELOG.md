# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 1.9.0 — 2026-11-05

First public release.

### Added

- Signed `mesh/1` protocol: Ed25519 over RFC 8785 canonical JSON, with expiry
  (at most ten minutes), replay and policy-digest checks before execution.
- `mesh-node` and `mesh-client`, configured by flags, environment and YAML.
- Executors: fake, Ollama and an opt-in CLI agent. A node may run several and a
  request names the one it wants. Executors report token usage, timings and
  cost where their model does.
- HTTP/SSE and libp2p transports behind a shared contract.
- Discovery: static peers, mDNS, and optional Kademlia DHT and Nostr relays,
  with a per-source peer budget and address checks.
- SQLite sessions and signed portable checkpoints, so another node can continue
  a conversation without replaying acknowledged turns.
- Trust profiles and prompt sensitivity, so private work does not reach a
  public node.
- Authorization, off by default: capability grants, checkpoint push proofs and
  a local sender deny list. Per-sender concurrency and rate limits and HTTP
  connection caps are on by default.
- Software attestation with challenge-response, advisory only.
- Content-free structured logs, optional OpenTelemetry spans and a read-only
  `mesh-inspector`.

Known limitations are listed in [SECURITY.md](SECURITY.md) and the
[limitations](docs/LIMITATIONS.md#not-proven).

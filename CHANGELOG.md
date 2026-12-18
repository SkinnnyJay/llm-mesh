# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The minimum Node.js version is now 22.12.0. The previously declared 20.19.3
  could not run the libp2p transport.

### Fixed

- A missing or unlaunchable CLI agent binary now fails the request. It used to
  raise an unhandled `error` event that terminated the node.

### Security

- The in-memory replay store refuses new envelopes when full of live ids
  (`RESOURCE_EXCEEDED`, logged as `replay.full`) instead of evicting the
  oldest. A flood of fresh keys could previously make a captured envelope run
  again. `ReplayMemory.remember` may now throw `ReplayMemoryFullError`
  ([ADR 0024](docs/adr/0024-replay-claims-and-envelope-lifetime.md)).
- A resume (`Last-Event-ID` or `resumeFromSequence`) now counts against the
  per-sender rate limit. A held envelope could previously pull cached output
  without bound ([ADR 0027](docs/adr/0027-resume-is-rate-limited.md)).
- Upgraded the libp2p set, including GossipSub 16 to 17, which bounds the
  topic subscriptions tracked per peer (GHSA-x2vm-cf3p-m2w8), and
  `@libp2p/crypto` 5.2.1 (GHSA-rvfr-cqwq-rc4j). Updated `semver`
  (GHSA-rfgr-cjwv-66j6). The GossipSub wire protocol is unchanged.

## [1.9.0] - 2026-11-05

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

[Unreleased]: https://github.com/SkinnnyJay/llm-mesh/compare/v1.9.0...HEAD
[1.9.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.9.0

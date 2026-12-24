# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.2] - 2026-12-24

### Fixed

- `vite` is raised to 7.3.8, which fixes a dev-server advisory.

### Changed

- Dependencies are current within their ranges, including the libp2p packages and OpenTelemetry. Biome and `nostr-tools` stay pinned.
- The project site has a mobile layout, reduced-motion support and better contrast.
- Dependabot runs monthly and skips major updates.

## [1.9.1] - 2026-12-18

### Changed

- The minimum Node.js version is now 22.12.0. The previously declared 20.19.3
  could not run the libp2p transport.
- Continuing a session across `mesh-client` calls now requires `--state-dir`, so
  the calls share one key. Without it each call signs with a new key and is
  refused as a different sender ([ADR 0028](docs/adr/0028-sessions-have-an-owner.md)).

### Fixed

- A checkpoint carrying a field the receiving node does not know is refused with
  a message that names the field and says to upgrade, instead of a bare
  "invalid checkpoint". Nodes that predate `ownerNodeId` still answer
  `SCHEMA_INVALID` to checkpoints that carry it, so upgrade every node that may
  receive a checkpoint before upgraded nodes issue them
  ([ADR 0028](docs/adr/0028-sessions-have-an-owner.md)).

- A session stored before sessions had owners can no longer be claimed by the
  next sender to name it. It is refused (`POLICY_DENY`, "session has no recorded
  owner") until an operator records the owner with the command in
  [ADR 0028](docs/adr/0028-sessions-have-an-owner.md).

- A missing or unlaunchable CLI agent binary now fails the request. It used to
  raise an unhandled `error` event that terminated the node.
- The libp2p transport now enforces an execution deadline (120 s), a first-line
  read deadline (10 s) and a node-wide cap on executions (32), as the HTTP
  transport does; the Ollama executor cancels a request after 120 s
  (`timeoutMs`).
- The SQLite store keeps at most 10,000 sessions (`maxSessions`), dropping the
  least recently updated.
- `mesh-inspector` refuses a Host other than its bound address, proxies only
  `/health`, `/v1/stats`, `/v1/profile`, `/v1/attestation` and
  `/v1/capabilities`, serves them as non-sniffable JSON with a CSP, and answers
  errors with a constant body. `mesh-lab` refuses a foreign Host or Origin.
- The cli-agent executor no longer corrupts a multibyte character split across
  stdout chunks, and reports a missing binary or bad working directory as
  `EXECUTOR_UNAVAILABLE`.
- Envelope `senderPublicKey` and `signature` must be lowercase hex of the exact
  Ed25519 length, and hex decoding rejects non-hex input. Clients that sent
  other values were already refused at signature verification.
- The checkpoint export token is sent only to owned peers over https, libp2p or
  loopback, never to a public or discovered peer, and a gateway now forwards its
  grant when it pushes a checkpoint, so failover works with `trustedGrantRoots`
  and `requireCheckpointProof`.
- A gateway no longer hands a private transcript to a public peer after a
  restart or cache eviction: a cached checkpoint whose policy digest is not the
  current turn's is treated as owned-peer-only.
- An ownerless checkpoint can no longer replace an owned session's transcript,
  and a gateway refuses a sender that is not the owner named in the session's
  cached checkpoint.
- A session with 64 live envelopes refuses the next (`RESOURCE_EXCEEDED`)
  instead of dropping the oldest replay id from its checkpoint, which let a
  failed-over node execute that envelope again. No wire change.

### Security

- A session now belongs to the sender that opened it. Another sender naming the
  same `sessionId` is refused with `POLICY_DENY` and no longer receives the
  transcript as history. Checkpoints carry an optional signed `ownerNodeId`, so
  the owner keeps the session on failover; SQLite stores gain an
  `owner_node_id` column ([ADR 0028](docs/adr/0028-sessions-have-an-owner.md)).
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

First public release. Versions before 1.9.0 were internal and are not listed.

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

[Unreleased]: https://github.com/SkinnnyJay/llm-mesh/compare/v1.9.2...HEAD
[1.9.2]: https://github.com/SkinnnyJay/llm-mesh/compare/v1.9.1...v1.9.2
[1.9.1]: https://github.com/SkinnnyJay/llm-mesh/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.9.0

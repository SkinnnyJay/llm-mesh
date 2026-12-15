# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.9.0] — 2026-11-05

### Removed

- **The admin console**, and everything built for it: the admin API
  (`@mesh/admin-http`), the web console (`mesh-admin`), the per-node metrics
  store (`@mesh/metrics`), interaction records, the agent supervisor, live
  limit changes, the in-memory log tail, and every `MESH_ADMIN_*` variable.
  A node no longer writes metrics tables to its SQLite file; tables left by
  1.7.0 or 1.8.0 are unused and harmless. See
  [ADR 0027](docs/adr/0027-admin-console.md), now withdrawn.

### Kept

- Executors still report the usage their models track, on the wire
  ([ADR 0026](docs/adr/0026-executors-report-usage.md)). Inside `mesh-node`,
  the fake executor no longer reports usage by default; tests that want it
  ask for it.

## [1.8.0] — 2026-11-05

### Added

- **A Security page in the admin console.** It shows refusals by reason
  over time, the senders refused most, and per agent: sender limits,
  connections, refusals at the per-client cap, the deny list, grant expiry and
  attestation.
- **Tokens per second, queue wait and thinking share**, as measures for charts,
  custom metrics and alerts, and on the overview and agent pages. The agent
  page also shows how many requests ran locally, were forwarded, or resumed.
- **Login attempts are logged** (`admin.login`, with the client address and
  the outcome, never the password).

### Fixed

- **A forwarded request was counted twice** when the console watched both the
  gateway and the peer that ran it. Rollups now record the serving peer, and
  views that add agents together count the request once, under the peer
  ([ADR 0027](docs/adr/0027-admin-console.md)). Rollups written by 1.7.0 have no
  peer recorded, so their forwarded requests can still be counted twice until
  they age out. The SQLite table is migrated on first start.
- Two nodes with the same name, such as two machines named after their
  hostname, drew as one line. A remote agent whose name is taken is now shown
  as `name @ target`.

## [1.7.0] — 2026-11-04

### Added

- **Executors report usage** ([ADR 0026](docs/adr/0026-executors-report-usage.md)).
  The `usage` event carries thinking tokens, the model, load, prompt and
  generation times, and a reported cost. Ollama and cli-agent fill in what
  their models track; the fake executor reports deterministic counts.
- **An admin console** ([ADR 0027](docs/adr/0027-admin-console.md)), off
  unless `MESH_ADMIN_PASSWORD` is set. It is served on `MESH_ADMIN_PORT` (8790)
  and shows:
  - an overview time series of requests, tokens, failures, cost and p95
    latency per agent, with a side panel of active agents, top token usage,
    totals and the newest requests, live over server-sent events;
  - per agent: metrics, a filterable interaction list, health (memory, event
    loop, cached sessions, replay entries, store size, open files, Ollama's
    installed and loaded models, connections), live limits, effective config
    with each value's source, and a log tail;
  - per request: a phase timeline, token and timing figures with who reported
    them, and placement explained, both the candidates and each attempt;
  - custom metrics, alert rules with a banner, a model price table for cost
    estimates, and an audit log of every change;
  - agents created, started, stopped and removed from the page, each its own
    node on a loopback port;
  - other nodes' consoles beside this one (`MESH_ADMIN_TARGETS`), and a
    Prometheus endpoint at `/admin/v1/prometheus`.
- **Per-node metrics** (`@mesh/metrics`): content-free interaction records,
  per-minute rollups for `MESH_ADMIN_RETENTION_DAYS` (7), then gzip chunks of
  `MESH_ADMIN_CHUNK_DAYS` (7), `MESH_ADMIN_ARCHIVE_CHUNKS` (52) of them kept.
- Per-sender limits, the deny list and connection caps change on a running
  node, without a restart.

### Changed

- The fake executor emits a `usage` event before `completed`.

## [1.6.0] — 2026-11-04

### Added

- **`--trusted-proxy <address|cidr>`** (repeatable, or `MESH_TRUSTED_PROXIES`)
  exempts a reverse proxy from the per-client connection cap. Its pooled
  sockets carry many clients' requests, so counting them per address capped
  every client behind it together. Loopback is not exempt unless named,
  because a same-host tunnel makes every internet client look like loopback.
- **`mesh-node doctor` checks this host's open-file limit** against
  `--max-connections`, plus libp2p's own 300 when libp2p runs, and warns when
  the node would run out of descriptors before the cap fires. Doctor takes
  `--max-connections` itself, and reports a malformed value as a failed check.

### Fixed

- An IPv4-mapped entry such as `::ffff:10.0.0.0/8` is read as the IPv4 range
  it names, not as the IPv6 range `::/8`.

### Documented

- libp2p was never uncapped: its connection manager holds 300 connections and
  rate-limits inbound connections per host. `--max-connections` applies to
  the HTTP listener only.

## [1.5.0] — 2026-11-04

### Added

- **Connection caps** ([ADR 0025](docs/adr/0025-connection-limits.md)).
  `--max-connections-per-address` (default 64) limits the sockets one client
  may hold open, and `--max-connections` (default 1024) limits the node's
  total. A client is one IPv4 address or one global IPv6 /64; link-local and
  unique-local addresses count individually. A socket over the per-client cap
  is answered `503` with `Retry-After: 1` and closed as soon as it connects. `0` disables either cap. Both are also
  available as `MESH_MAX_CONNECTIONS_PER_ADDRESS` and `MESH_MAX_CONNECTIONS`,
  and as YAML keys.
- The hostile-traffic eval gains L4: a hundred sockets from one address are
  held to the cap, and the node serves again once they go.

### Changed

- **Behind a reverse proxy, raise or disable the per-address cap.** Every
  client there shares the proxy's address, so 64 sockets is a budget for all
  of them together.

## [1.4.0] — 2026-11-04

### Added

- **The hostile-traffic eval** (`tests/evals/pressure-hostile.test.ts`) drives
  a real node over HTTP with what strangers send. It floods a thousand
  malformed, oversized, tampered, expired and over-long envelopes, sends fifty
  copies of one envelope at once, and holds a hundred sockets mid-request. It
  found every fix below.
- **`requestTimeoutMs`** on the HTTP transport. It is how long a client has to
  send its whole request, and defaults to ten seconds.

### Changed

- **An envelope may live at most ten minutes, and may not be issued more than
  a minute in the future**
  ([ADR 0024](docs/adr/0024-replay-claims-and-envelope-lifetime.md)). This
  is a wire rule: a sender that signs longer lifetimes is now refused with
  `POLICY_DENY`, as is one that expires before it is issued. Before this, an
  envelope valid until 2099 held its replay record until 2099. `client-core`
  throws at construction when `expiresInMs` is over the cap.
- **`ReplayMemory.remember()` returns `Promise<boolean>`**, `true` when this
  call claimed the id. A custom store that returns nothing no longer compiles,
  because it would silently keep the race fixed below.
- **`useEffect` is banned** in all its forms, by a Biome plugin that fails
  `npm run lint` ([ADR 0023](docs/adr/0023-biome-bans-useeffect.md)). The
  mesh-lab UI no longer uses it.

### Fixed

- Fifty concurrent copies of one signed envelope could all execute. Replay
  memory checked for the id and then wrote it, with an await between them.
  `ReplayMemory.remember()` is now an atomic claim, and a copy that loses the
  claim is refused as `REPLAY`. The claim now comes after the rate limit, so a
  request refused for volume can be retried with the same envelope.
- The same race let one checkpoint push proof be used more than once.
- The SQLite replay store could shorten an entry's lifetime when a copy with
  an earlier expiry arrived, reopening the replay window. It now keeps the
  later expiry. Expiries adopted from a checkpoint are capped at the longest
  an envelope can live, so a bad issuer cannot pin a row forever.
- A client that never finished its request held its socket for up to five
  minutes, so a few thousand stalled sockets could exhaust a node's file
  descriptors. The node now closes them after ten seconds.
- Stopping a node hung for as long as any client was mid-request. Shutdown
  now closes connections that never finished sending a request, and still
  lets running executions finish.

## [1.3.0] — 2026-11-04

### Added

- **`--nostr-announcer <nodeId>`** (repeatable, or `MESH_NOSTR_ANNOUNCERS`)
  makes `--nostr-peers` accept relay announcements only from the node ids you
  name ([ADR 0022](docs/adr/0022-discovered-peer-budget.md)). Strangers are
  dropped before signature verification, so a flood cannot crowd a named node
  out of the verification queue.
- **The M7e gate** runs Nostr discovery against a hostile in-memory relay that
  floods, stalls, ignores filters and sends garbage. It found the two fixes
  below.

### Fixed

- Discovery put no limit on the peer list. A relay streaming valid
  announcements added every one, and so could anyone on the LAN over mDNS. One
  source now adds at most 64 peers per browse.
- Discovery accepted any announced address, including
  `http://169.254.169.254`, URLs with credentials or a path, `file://` URLs
  and strings that are not URLs. A discovered `http(s)` address must now be a
  bare origin on a host that is not link-local or unspecified.

### Documented

- The skipped-test counts in `SETUP.md` and `STATUS.md` disagreed with the
  suite and with each other, and no gate can check them without running the
  suite. The docs now name what skipped tests need instead of a number.

## [1.2.0] — 2026-11-04

### Added

- **A `--gossip` gateway places peers from their capability records**
  ([ADR 0021](docs/adr/0021-placement-reads-capability-gossip.md)). Nodes have
  published signed capability records since M7, and nothing read them. A
  gateway now keeps the latest record per peer and probes only peers it has no
  live record for.

### Fixed

- A peer that accepted a capabilities probe and never answered stalled every
  request that named an executor until the gateway restarted. Probes are now
  cut off after one second, and the libp2p request/response helper has a
  ten-second deadline over dial and reply.
- Probe answers were cached for the life of the node, so a peer that restarted
  with new executors, or was down at its first probe, was never re-learned.
  Answers now expire after five minutes and failures after 30 seconds. The
  cache holds at most 1,024 peers.
- A gateway waited for every peer's probe before forwarding, even after one
  peer was known to run the requested kind. It now forwards as soon as one is.
- Private work probed public peers it could never be sent to. Only peers the
  trust filter keeps are probed now.
- When no trusted peer runs the requested kind, the gateway now answers
  `EXECUTOR_UNAVAILABLE`, not `POLICY_DENY`, so clients retry elsewhere instead
  of stopping. The kind is quoted in the message.
- A `peerExecutors` hook that threw synchronously failed the request instead of
  leaving the peer unknown.
- `check-test-coverage` reported a test file deleted from disk but not from the
  index as uncovered, and `check-doc-links` crashed with `ENOENT` on a markdown
  file deleted the same way. Both now share one helper that lists only files
  that exist.
- A property test in `logging-properties.test.ts` failed whenever fast-check
  generated a field name the logger lists, such as `to`. Listed fields carry
  their value by design, so the property now covers unlisted names only.

### Security

- `fastify` 5.10.0 → 5.12.8 and `zod` 4.4.3 → 4.6.7, closing the high-severity
  advisories `npm audit` reported against them, along with the transitive
  `fast-uri` and the dev-only `vite`, `vitest`, `nanoid` and `source-map-js`.
  `npm audit` now reports none.

## [1.1.0] — 2026-08-23

### Added

- **A node may run several executors, and a request names the one it wants**
  ([ADR 0019](docs/adr/0019-multiple-executors-per-node.md)). `--executor` now
  repeats, and the requested kind travels inside the signed payload where the
  envelope signature already covers it. `NodeCapabilities` and grant scopes have
  always described executors as a set; a node that matched at most one element
  made the wire format a description of a machine that could not exist.
- **Placement prefers a peer that runs the requested executor**
  ([ADR 0020](docs/adr/0020-executor-aware-placement.md)). A gateway asks each
  candidate `/v1/capabilities` — once per peer, eight at a time, and only when a
  request names a kind — then ranks: peers that run it first, peers it could not
  reach behind them, peers that answered without it dropped. Trust still runs
  first and unchanged, and an advertised set stays a claim: it orders and skips,
  it never vouches. When capability empties the list the denial says so instead
  of blaming trust.
- **A per-sender rate limit**, a token bucket refilling continuously over a
  minute (default 120). The concurrency cap bounds requests in flight and says
  nothing about volume: a sender that waits for each answer before sending the
  next never trips it, however many it sends. Continuous rather than windowed,
  because a window boundary lets a sender spend a full allowance twice in
  quick succession.
- **The `checkpointPush` grant scope is enforced** where an operator has set
  `--require-checkpoint-proof`. [ADR 0014](docs/adr/0014-fleet-capability-grants.md)
  cut this scope because a credential on an unauthenticated route is a bearer
  token; [ADR 0017](docs/adr/0017-checkpoint-push-proof.md) supplied the missing
  half. A principal trusted to run work is now separable from one trusted to
  install a transcript. Gateways carry their own credential via `--grant`.

### Fixed

- `check-test-coverage` enumerated test files with plain `git ls-files`, so an
  uncommitted test — the one most likely to be missing from a project — was
  invisible and the gate passed while ignoring it.

### Documented

- [ADR 0018](docs/adr/0018-replay-memory-is-per-node.md) records that replay
  memory is per node, so an envelope can execute once *per node* within its
  expiry window. A decision with a stated blast radius, not an oversight.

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

[1.9.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.9.0
[1.8.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.8.0
[1.7.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.7.0
[1.6.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.6.0
[1.5.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.5.0
[1.4.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.4.0
[1.3.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.3.0
[1.2.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.2.0
[1.1.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.1.0
[1.0.1]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.0.1
[1.0.0]: https://github.com/SkinnnyJay/llm-mesh/releases/tag/v1.0.0

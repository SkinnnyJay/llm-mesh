# Roadmap

What is built, what is deliberately not, and what is next. The short version of
the goal is in [`GOAL.md`](GOAL.md); the reasoning behind individual decisions
is in [`adr/`](adr/).

## Built

| Capability | Notes |
|---|---|
| Signed protocol | Ed25519 over RFC 8785 canonical JSON; expiry, replay, and a policy digest checked before execution ([ADR 0001](adr/0001-protocol-wire-invariants.md)) |
| Node + client CLIs | `mesh-node`, `mesh-client`; YAML, environment, and flags with one documented precedence order |
| Executors | Fake, [Ollama](adr/0011-cli-agent-executor.md), and an opt-in CLI-agent adapter behind the same interface. A node may run several and a request names the one it wants ([ADR 0019](adr/0019-multiple-executors-per-node.md)) |
| Transports | HTTP/SSE and libp2p, proven interchangeable by a shared contract suite |
| Discovery | Static peers, mDNS, optional Kademlia DHT and Nostr rendezvous — all off by default ([ADR 0008](adr/0008-kad-dht-peer-routing.md), [ADR 0009](adr/0009-nostr-discovery.md)). Discovered peers are budgeted and address-checked, and relay announcers can be allowlisted ([ADR 0022](adr/0022-discovered-peer-budget.md)) |
| Durable sessions | SQLite by default, memory for tests; compare-and-set writes under a shared contract |
| Portable checkpoints | Signed, transferable session state; a replacement node continues a conversation without replaying acknowledged turns |
| Placement and trust | Peers carry a trust profile, prompts carry a sensitivity, and private work never reaches a public peer; within what trust allows, a request naming an executor prefers a peer that runs it ([ADR 0020](adr/0020-executor-aware-placement.md)), learned from capability gossip where a gateway has it ([ADR 0021](adr/0021-placement-reads-capability-gossip.md)) |
| Authorization | Root-signed [capability grants](adr/0014-fleet-capability-grants.md) scoped to executors and checkpoint push, per-sender concurrency and rate limits, and [proof of who delivered a checkpoint](adr/0017-checkpoint-push-proof.md) |
| Hostile load | Atomic replay claims, a ten-minute envelope lifetime, a ten-second request timeout, and per-address connection caps, all driven by a hostile-traffic eval ([ADR 0024](adr/0024-replay-claims-and-envelope-lifetime.md), [ADR 0025](adr/0025-connection-limits.md)) |
| Attestation | Software self-report plus challenge–response, kept explicitly advisory ([ADR 0004](adr/0004-pluggable-attestation.md)) |
| Observability | Content-free structured logs and optional OpenTelemetry spans ([ADR 0012](adr/0012-opentelemetry-tracing.md)). Executors report the token usage, timings and cost their models track ([ADR 0026](adr/0026-executors-report-usage.md)) |
| Admin console | An optional, password-protected console on each node: live time series of requests, tokens, cost and latency per agent, top token usage, health and memory, a request timeline with placement explained, live limits, custom metrics, alerts, a price table, an audit log, and agents created and stopped from the page. Each node keeps its own 7-day metrics, then compressed weekly chunks; no collector ([ADR 0027](adr/0027-admin-console.md)) |

## Next

- **Saved views and alert delivery in the admin console.** Alerts show as a banner on an open console; nothing pages anyone yet, and a saved dashboard layout is not built ([ADR 0027](adr/0027-admin-console.md)).
- **Real-relay testing for Nostr discovery.** The M7e gate runs the adapter against a hostile in-memory relay ([ADR 0022](adr/0022-discovered-peer-budget.md)). It has still never faced a real relay's rate limits, NIP-42 auth, or partial propagation between relays.

## Deliberately not built

These are refusals with reasons, not omissions.

- **A required central service.** Static peers and direct links must always work. Relays and registries may exist; none may be mandatory.
- **Hardware-rooted attestation.** Interfaces exist, backends do not ([ADR 0004](adr/0004-pluggable-attestation.md)).
- **A shared ledger of connections or peer behaviour** ([ADR 0016](adr/0016-no-connection-ledger.md)).
- **A shared replay store.** Replay memory stays per node; an envelope can be replayed once per node inside its expiry window, which is documented rather than solved ([ADR 0018](adr/0018-replay-memory-is-per-node.md)).
- **Tor as a transport** — deferred, and it would buy anonymity rather than confidentiality ([ADR 0015](adr/0015-tor-as-a-transport-adapter.md)).
- **Marketplaces, tokens, and global reputation.** Out of scope for this project.

## Known limitations

Kept in [`../SECURITY.md`](../SECURITY.md), where they are easier to find.

One is worth repeating here: **continuous integration is configured but does not
run.** Every GitHub Actions dispatch is refused before starting because the
account's Actions billing is unsettled, so the workflows are `workflow_dispatch`
only and `npm run verify` is the gate that actually runs. See
[`../CONTRIBUTING.md`](../CONTRIBUTING.md).

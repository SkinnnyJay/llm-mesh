# Roadmap

What is built, what is deliberately not, and what is next. The short version of
the goal is in [`GOAL.md`](GOAL.md); the reasoning behind individual decisions
is in [`adr/`](adr/).

## Built

| Capability | Notes |
|---|---|
| Signed protocol | Ed25519 over RFC 8785 canonical JSON; expiry, replay, and a policy digest checked before execution ([ADR 0001](adr/0001-protocol-wire-invariants.md)) |
| Node + client CLIs | `mesh-node`, `mesh-client`; YAML, environment, and flags with one documented precedence order |
| Executors | Fake, [Ollama](adr/0011-cli-agent-executor.md), and an opt-in CLI-agent adapter behind the same interface |
| Transports | HTTP/SSE and libp2p, proven interchangeable by a shared contract suite |
| Discovery | Static peers, mDNS, optional Kademlia DHT and Nostr rendezvous — all off by default ([ADR 0008](adr/0008-kad-dht-peer-routing.md), [ADR 0009](adr/0009-nostr-discovery.md)) |
| Durable sessions | SQLite by default, memory for tests; compare-and-set writes under a shared contract |
| Portable checkpoints | Signed, transferable session state; a replacement node continues a conversation without replaying acknowledged turns |
| Placement and trust | Peers carry a trust profile, prompts carry a sensitivity, and private work never reaches a public peer |
| Authorization | Root-signed [capability grants](adr/0014-fleet-capability-grants.md), per-sender concurrency and rate limits, and [proof of who delivered a checkpoint](adr/0017-checkpoint-push-proof.md) |
| Attestation | Software self-report plus challenge–response, kept explicitly advisory ([ADR 0004](adr/0004-pluggable-attestation.md)) |
| Observability | Content-free structured logs and optional OpenTelemetry spans ([ADR 0012](adr/0012-opentelemetry-tracing.md)) |

## Next

- **Read the `checkpointPush` grant scope.** Proof of possession ([ADR 0017](adr/0017-checkpoint-push-proof.md)) made the route safe to authorize; deciding to authorize it is a separate change.
- **Multiple executors on one node.** Today a node runs exactly one, so a grant's executor array is the set a principal may reach across a fleet rather than a choice within a node. A node offering both a text model and a tool-executing agent would need placement to choose between them.
- **Hostile-relay testing for Nostr discovery.** [ADR 0009](adr/0009-nostr-discovery.md) is explicit that the adapter has never faced a real relay's rate limits, moderation, or an adversary.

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

# Architecture decision records

Each record states a decision, the context that forced it and what it costs.
A foundational change gets a record before the code, as
[CONTRIBUTING](../../CONTRIBUTING.md#what-makes-a-good-change) describes.
Records are not rewritten after acceptance. A later record supersedes an earlier
one and says so in its header.

Every record opens with a `Status` (Proposed, Accepted, Deferred, Superseded)
and a `Date`.

| ADR | Title | Status |
|---|---|---|
| [0001](0001-protocol-wire-invariants.md) | Protocol wire invariants (transport-independent) | Accepted |
| [0002](0002-peerid-nodeid-binding.md) | PeerId ↔ NodeId binding via a shared Ed25519 seed | Accepted |
| [0003](0003-release-attestation.md) | Release attestation: Ed25519 mesh manifests + Cosign keyless | Accepted |
| [0004](0004-pluggable-attestation.md) | Pluggable attestation: software evidence now, hardware roots later | Accepted |
| [0005](0005-libp2p-peer-allowlist.md) | libp2p peer allowlist: reachability, not authorization | Accepted |
| [0006](0006-executor-cancellation-abortsignal.md) | Executor cancellation is AbortSignal-only (no separate `cancel(executionId)`) | Accepted |
| [0007](0007-nat-traversal-autonat-dcutr.md) | NAT traversal: AutoNAT and DCUtR, and what loopback cannot prove | Accepted |
| [0008](0008-kad-dht-peer-routing.md) | Kademlia peer routing, and the bootstrap problem it does not solve | Accepted |
| [0009](0009-nostr-discovery.md) | Optional Nostr discovery, and why a relay is never an authority | Accepted |
| [0010](0010-multihost-proof.md) | Proving P2P discovery across a boundary, and what a boundary made of Docker is worth | Accepted |
| [0011](0011-cli-agent-executor.md) | CLI-agent executor subprocess interface | Accepted |
| [0012](0012-opentelemetry-tracing.md) | OpenTelemetry tracing: MeshTracer port, three spans, app-edge OTLP | Accepted |
| [0013](0013-mesh-lab-app-ui.md) | Mesh Lab (devtools) App-UI stack | Accepted |
| [0014](0014-fleet-capability-grants.md) | Fleet capability grants, and what a credential may bind to | Accepted |
| [0015](0015-tor-as-a-transport-adapter.md) | Tor is a transport adapter, deferred, and it buys anonymity not confidentiality | Deferred |
| [0016](0016-no-connection-ledger.md) | Nodes keep no shared ledger of connections, relays, or peer behaviour | Accepted |
| [0017](0017-checkpoint-push-proof.md) | Proving who pushed a checkpoint | Accepted |
| [0018](0018-replay-memory-is-per-node.md) | Replay memory stays per node, and what that leaves open | Accepted |
| [0019](0019-multiple-executors-per-node.md) | A node may run several executors, and a request names the one it wants | Accepted |
| [0020](0020-executor-aware-placement.md) | Placement prefers a peer that runs the requested executor | Accepted |
| [0021](0021-placement-reads-capability-gossip.md) | A gossip-enabled gateway places peers from their capability records | Accepted |
| [0022](0022-discovered-peer-budget.md) | A budget and an address rule for discovered peers | Accepted |
| [0023](0023-biome-bans-useeffect.md) | Biome bans `useEffect` | Accepted |
| [0024](0024-replay-claims-and-envelope-lifetime.md) | Replay memory is a claim, and an envelope's lifetime is bounded | Accepted |
| [0025](0025-connection-limits.md) | Cap the sockets one address, and the whole node, may hold | Accepted |
| [0026](0026-executors-report-usage.md) | Executors report the usage their models track | Accepted |
| [0027](0027-resume-is-rate-limited.md) | A resume passes the sender's rate limit | Accepted |
| [0028](0028-sessions-have-an-owner.md) | A session belongs to the sender that opened it | Accepted |

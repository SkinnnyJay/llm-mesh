# ADR 0008 — Kademlia peer routing, and the bootstrap problem it does not solve

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design + M7c (peer routing slice)  

## Context

Everything a mesh node can reach today, it was told about: a `--peer` multiaddr, a `--peer` HTTP url, or an mDNS advertisement on the same LAN. That is enough for the owned-LAN audience the POC targets, and it satisfies invariant 1 (no required central service) in the strongest possible way — there is nothing to depend on.

It stops working at the next step up. Two people who each run a node and want to route work to each other have no way to turn "I know your node id" into "I can reach your node," short of exchanging a current multiaddr out of band every time an address changes. mDNS does not cross a LAN. The remaining options are a hosted registry (invariant 1, refused) or a distributed hash table.

Kademlia is the answer libp2p already ships: peers store `peerId → addresses` records in a routing table sharded by XOR distance, and a lookup walks progressively closer peers until it finds the record or runs out. It needs no coordinator, and `@libp2p/kad-dht` implements it against the same `@libp2p/interface@^3` set the rest of this adapter is pinned to.

The honest problem is bootstrap. **A DHT is a way to search a network you have already joined, not a way to join one.** A node with an empty routing table can query nobody. Something has to supply the first peer. IPFS solves this with a hardcoded public bootstrap set, which is exactly the required central service invariant 1 forbids — one operator's decision about whose infrastructure everyone depends on, plus an eclipse surface for whoever controls it.

## Decision

Adopt `@libp2p/kad-dht@16.4.1` (pinned exact, with `@libp2p/ping@3.1.10`, which it declares as a service dependency), **off by default**, on a **mesh-specific protocol**, with **no default bootstrap set**.

- `createLibp2pPeerTransport({ dht, bootstrapPeers })` registers `dht: kadDHT(...)` alongside `ping` and `identify`. `bootstrapPeers` are multiaddrs dialed once after `listen()`; the DHT's topology listener adds whoever answers to the routing table.
- **Protocol `/mesh/1/kad/1.0.0`**, not `/ipfs/kad/1.0.0`. A mesh node joins its operator's mesh DHT; it does not join the public Amino DHT, does not answer strangers' IPFS queries, and does not put mesh records where the IPFS network stores content routing.
- **`peerInfoMapper: passthroughMapper`.** The default (`removePrivateAddressesMapper`) drops loopback and RFC1918 addresses, which is right for a public DHT and wrong for a mesh whose current audience is a LAN — it would make every peer in the target deployment unroutable.
- **`clientMode: false`.** The automatic client→server switch waits for a publicly dialable address, so a LAN-only mesh would consist entirely of clients and answer no queries at all. Turning on `--dht` means serving the mesh DHT, not just consuming it.
- Surface: `mesh-node start --dht` (or `MESH_DHT=1`) and `--bootstrap <multiaddr>` repeatable (or `MESH_BOOTSTRAP_PEERS`). When `--bootstrap` is absent, the libp2p addresses already passed as `--peer` seed the table, so an operator who configured peers does not repeat them.
- Either flag without `--transport libp2p|both` is a **startup error**, and `--bootstrap` without `--dht` is a startup error, matching `--relay`, `--allowed-peer`, and the NAT flags. A routing feature that quietly does nothing would be read as "routing is on."
- **No default bootstrap set, hardcoded or otherwise.** Operators bring their own. A single node one of them already runs is enough to seed a mesh; that is a peer they chose, not infrastructure this project imposed.
- Bootstrap dials are best effort and individually bounded (5s): a seed that is down costs a timeout, not a node that will not start.
- The peer allowlist (ADR 0005) still gates every connection, including ones the DHT names. Routing answers "where is this peer"; it never answers "may I talk to it."

`findPeer(peerId)` on the transport wraps `libp2p.peerRouting.findPeer` and returns one dialable multiaddr with the peer id encapsulated, or `null`. A query that completes without an answer is a result, not an error — "nobody in this mesh knows" is the normal outcome for a peer that is offline or in another mesh.

## Consequences

- What the tests prove: three nodes on loopback form a DHT through one operator-supplied bootstrap peer, and the third resolves the second's peer id into an address it was never configured with; the resolved address is dialable; the mesh kad protocol is answered when `--dht` is on and unanswered by default; the IPFS protocol is never answered; a signed execute stream still works with the DHT on; a dead bootstrap peer does not block startup (`adapters/transport-libp2p/tests/libp2p-dht.test.ts`). The M7c gate repeats the discovery through the real `startNode` path and then runs a real client turn over the discovered address (`tests/e2e/m7c-dht-gate.test.ts`).
- What the tests explicitly prove is *missing*: with no bootstrap peer, the same query finds nothing, however alive the target is. That negative is gated in both suites, because it is the feature's actual boundary.
- **What the tests do not prove:** anything about scale, churn, or hostility. Three cooperating processes on one host is not a network. Kademlia's known attacks — Sybil nodes crowding a key's neighbourhood, eclipsing a victim's routing table, poisoning records — need many nodes and an adversary to demonstrate, and none of them are mitigated here beyond what the allowlist and envelope signatures already do. Routing latency, republish intervals, and behaviour under NAT are equally untested.
- A DHT record says where a peer id claims to live. It is not a capability claim, not an admission decision, and not a trust signal (invariant 2). Everything a discovered peer sends still passes signature, replay, expiry, and policy, and a discovered peer is never `owned`.
- Enabling the DHT means answering other peers' queries and storing their records: bandwidth and memory spent on the mesh rather than on this node's own work. Another reason the default is off.
- No new wire format and no custom handshake (invariant 7). This is upstream Kademlia on a renamed protocol id; another implementation speaking libp2p interoperates by pointing at the same protocol string.

## Rejected alternatives

- **A hardcoded public bootstrap list (IPFS-style).** Fastest path to "it just works," and a required central service in everything but name. It also hands whoever runs those nodes a first-class eclipse position over every mesh.
- **Joining the public Amino DHT on `/ipfs/kad/1.0.0`.** Free bootstrap and free peers, at the cost of putting mesh nodes in a global namespace with millions of strangers, answering their queries, and inheriting their attack surface — for a project whose audience ramp starts at "personal owned LAN."
- **Leaving `peerInfoMapper` at the default.** Correct for a WAN DHT, and it would silently make the DHT useless for every deployment this POC actually has, which is the worst failure mode: a feature that is on and finds nothing.
- **Auto server mode (`clientMode` unset).** The upstream default, and on a LAN it produces a DHT of pure clients where every query fails. Reconsider once AutoNAT's verdict is trustworthy (ADR 0007) and nodes have real public addresses.
- **Rendezvous or a gossip-based peer exchange instead.** Rendezvous needs a rendezvous point, which is the central service again. Gossip already carries capability records (M7) but floods rather than routes, so it does not scale to "find one peer among many" — the two are complementary, not substitutes.
- **Shipping nothing until a multi-host DHT gate exists.** The same argument as ADR 0007, and the same answer: the service is the prerequisite for that test. Off by default, with the bootstrap dependency stated in the README, the flag help, and the tests, is the smaller lie.

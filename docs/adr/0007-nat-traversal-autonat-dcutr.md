# ADR 0007 — NAT traversal: AutoNAT and DCUtR, and what loopback cannot prove

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design + M7b (NAT traversal slice)  

## Context

M7 shipped circuit-relay v2 (`--relay` / `--relay-server`): a node behind a router can reserve a slot on a relay and be reached through it. Two things were still missing, and their absence is what makes "no required central service" hard for a home user.

1. **A node does not know whether it needs a relay.** It listens on `/ip4/…/tcp/0`, libp2p observes some addresses, and the node advertises them whether or not anything outside its LAN can reach them. Reserving a relay slot "just in case" spends someone else's bandwidth on a node that may be directly dialable; not reserving one strands a node that is not.
2. **A relayed connection stays relayed.** Every prompt byte and every token then flows through a third party's process. Invariant 4 says transport encryption does not hide content from the *executor*; it also does not make a relay hop free — it is latency, someone else's bandwidth, and one more machine that sees traffic patterns.

libp2p answers both with standard, specified protocols: **AutoNAT** (peers dial your observed addresses back and tell you whether it worked) and **DCUtR** (over an existing relayed connection, the two peers exchange observed addresses and dial each other simultaneously, so the NAT mappings punch through and the connection upgrades to direct).

The honest problem with adopting them is testing. Everything in this repo's gates runs on one host, on loopback, where every node is already directly dialable and there is no NAT to traverse. A green test suite here can prove the services are wired up and do not break the mesh protocols. It cannot prove a hole punch works.

## Decision

Adopt `@libp2p/autonat` and `@libp2p/dcutr`, pinned as part of the existing libp2p set, **off by default**, and state the limits of the evidence in the same breath as the feature.

- `createLibp2pPeerTransport({ autoNat, dcutr })` registers `autoNat: autoNAT()` and `dcutr: dcutr()` respectively. Both are independent booleans: AutoNAT is useful alone (reachability diagnosis), DCUtR is not (it upgrades relayed connections, so it wants `relay: true` next to it).
- Either option turns on `identify`, as `relay` and `gossip` already do. Both services work off the addresses identify observes, so enabling one without identify would be a silent no-op.
- Surface: `mesh-node start --autonat` / `--dcutr`, or `MESH_AUTONAT=1` / `MESH_DCUTR=1`. Two flags rather than one `--nat`, because they answer different questions and an operator diagnosing reachability should be able to turn on the probe without also opting into hole punching.
- Passing either without `--transport libp2p|both` is a **startup error**, matching `--relay` and `--allowed-peer`. A NAT flag that quietly does nothing would be read as "traversal is on."
- **Off by default.** AutoNAT makes this node dial arbitrary peers' addresses on their request (it is a mutual service: you answer probes as well as send them), and DCUtR makes it accept simultaneous-dial coordination. Neither is something a loopback dev node should start doing because it upgraded.
- The peer allowlist (ADR 0005) still gates every connection these services create. A hole-punched direct connection is a connection: outside the list, it is refused in both directions.

## Consequences

- What the tests prove: with `autoNat: true` the node answers `/libp2p/autonat/1.0.0`, with `dcutr: true` it answers `/libp2p/dcutr`, neither is answered by default, identify comes along automatically, and a two-node execute stream still carries a signed envelope end to end with both services plus relay enabled (`adapters/transport-libp2p/tests/libp2p-nat.test.ts`), including through the real CLI start path (`apps/mesh-node/tests/start.test.ts`).
- **What the tests do not prove:** that a node behind a home router becomes reachable. There is no NAT in a loopback test, so there is nothing to traverse — no address mapping, no timing race, no router that rewrites ports. Symmetric NATs defeat DCUtR outright, and AutoNAT's answer is only as good as the set of peers willing to dial you back, which on a mesh with no public bootstrap set is currently "the peers you already configured." Claiming NAT traversal works on this evidence would be exactly the "signed claim = enforced behaviour" mistake CLAUDE.md forbids.
- Verifying the real thing needs two hosts behind separate routers and a reachable relay — infrastructure this POC does not have. Until that exists, the README and LIBRARIES entries say "wired, unproven beyond loopback," and the milestone stays partial.
- Enabling AutoNAT costs outbound dials on behalf of other peers. On a public mesh that is an amplification surface; libp2p bounds it (concurrency and rate limits per peer), but it is another reason the default is off.
- No new wire format, no custom handshake (invariant 7). These are upstream libp2p protocols; another implementation speaking libp2p interoperates without knowing anything about mesh.

## Rejected alternatives

- **A single `--nat` flag enabling both.** Fewer characters, worse diagnosis: the first question a stuck operator has is "am I reachable," and that is AutoNAT alone. Two flags also keep the "DCUtR without relay does nothing" conversation visible.
- **On by default when `--relay` is set.** Defensible for DCUtR, but it would turn an existing flag into a different feature on upgrade, and it would enable AutoNAT's outbound-probe duty without anyone asking for it.
- **UPnP / NAT-PMP port mapping instead.** Complementary, not a substitute, and it depends on the router cooperating. Worth revisiting; it does not remove the need to know whether it worked, which is AutoNAT's job.
- **Shipping nothing until a two-host NAT gate exists.** The services are the prerequisite for that test, and leaving them out keeps the relay path stuck at "relayed forever." Shipping them off-by-default with an explicit honesty note is the smaller lie.
- **Running a public AutoNAT/relay bootstrap set.** That is a required central service in everything but name (invariant 1).

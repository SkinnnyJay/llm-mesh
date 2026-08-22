# ADR 0015 — Tor is a transport adapter, deferred, and it buys anonymity not confidentiality

**Status:** Deferred  
**Date:** 2026-08-22  
**Deciders:** project design + security review round 2  

## Context

The question arrives as "should we layer on Tor for added security." It is worth separating the two things that phrase runs together, because conflating them is exactly the failure invariant 2 exists to prevent.

Transport encryption already covers the wire: HTTPS where an operator supplies certificates, Noise on every libp2p link. What neither covers is **who talked to whom**. A network observer, and every relay in ADR 0009 or circuit-relay path in ADR 0007, can see which addresses exchanged traffic and when. A node's dial address is also its location: `--announce` and a Nostr announcement both publish an IP that resolves to a home or an office.

Tor addresses that and only that. It does **not** help with the thing operators most often assume it does — invariant 4 says privacy is a placement constraint, and the executor still sees every prompt in plaintext no matter how the bytes arrived. A public node running Tor reads your prompt exactly as well as a public node that is not.

So the honest framing: Tor is a **metadata-privacy** feature and a **NAT-traversal** feature. It is not a confidentiality feature, and shipping it as one would be a claim the code does not enforce.

## Decision

**Defer.** When it lands it lands as an adapter behind the existing `PeerTransport` port, never as a change to core or to the node's own configuration surface.

Three separable pieces, in increasing cost:

1. **Outbound proxying — already possible, no Tor code required.** `HttpPeerTransportOptions.fetch` accepts a dispatcher, threaded through dial to the execute stream, so an embedder can route peer traffic through a SOCKS5 listener without this project depending on one. This was completed as part of this ADR's investigation; before it, the control-plane helpers took an injected fetch but the execute path — the one carrying prompts — called the global directly, so the request that mattered was the one that could not be routed. That gap is closed and covered by `adapters/transport-http/tests/dispatch-seam.test.ts`.
2. **Inbound v3 onion service.** The interesting one, because it solves location privacy and NAT traversal in a single move and could replace circuit-relay for operators who want it. A node would publish a `.onion` address instead of an IP, and `reachesBeyondLoopback` would count it exactly as it counts a relay reservation — a publicly dialable address that a loopback bind does not describe.
3. **libp2p over Tor.** js-libp2p has no maintained onion transport. This is a build, not a configuration, and nothing in the current milestone ladder needs it.

## Consequences

- Piece 1 is done and is the whole of what "layer on Tor" needs from *this* repo today: an operator who wants Tor runs a Tor daemon and supplies a dispatcher. The mesh takes no opinion on what is behind the seam, which is what keeps adapters out of core.
- Pieces 2 and 3 stay out of the milestone ladder until something needs them. Neither is required for the failover demo.
- Adding Tor as a dependency would mean an external daemon. That does not break invariant 1 — Tor is decentralised, so it is not a required central *service* — but it is a heavy adopt and needs its own entry in `docs/LIBRARIES.md` when the time comes.
- **What must never be written in the README:** that Tor makes a public node safe to send private work to. It does not. Placement policy is the only thing that decides that, and Tor changes nothing about it.

## Rejected alternatives

- **Tor as a default, or as an always-on privacy story.** It would advertise a confidentiality property the executor model contradicts, and it would put a daemon in the critical path of a project whose first invariant is that static peers and direct links always work.
- **Baking a SOCKS client into `@mesh/transport-http`.** A dependency, a config surface, and an opinion about egress, in exchange for something a four-line dispatcher already does. The seam is the correct size.

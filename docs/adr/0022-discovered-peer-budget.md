# ADR 0022 — A budget and an address rule for discovered peers

**Status:** Accepted  
**Date:** 2026-11-04  
**Deciders:** project design  
**Related:** [ADR 0009](0009-nostr-discovery.md), which shipped Nostr discovery untested against a hostile relay

## Context

[ADR 0009](0009-nostr-discovery.md) named what its tests did not prove: no
hostile relay, no scale, and Sybil and spam unaddressed. The hostile-relay gate
(`tests/e2e/hostile-relay-gate.test.ts`) is that test, and its first run
found two things that verification cannot catch, because every announcement
involved was validly signed.

1. **Nothing bounded the peer list.** `mergeDiscoveredPeers` appended every
   announcement it saw. The adapter caps its own buffer, but the merge drains
   that buffer continuously, so a relay streaming announcements for the whole
   browse window added all 600 the gate sent. Keys are free, so the relay, or
   anyone on the LAN for mDNS, decided how large the list grew. Each entry is a
   placement candidate for the life of the node.

2. **Nothing checked the address.** An announcement could name
   `http://169.254.169.254`, a URL with credentials or a path,
   `file:///etc/passwd`, or a string that is not a URL. All nine the gate sent
   became peers. The gateway sends health checks and capability probes to every
   peer, and normal-sensitivity prompts to public ones, so whoever announced
   an address chose where those requests went.

## Decision

1. **One discovery source adds at most 64 peers per browse**
   (`MAX_DISCOVERED_PEERS_PER_SOURCE`). The browse ends when the budget is
   spent, so the node stops paying to verify announcements it can no longer
   add. Configured peers do not count against it.

2. **First come, first kept.** Once a peer is merged, nothing later in the
   browse removes it. Random sampling over the window looks fairer, but an
   attacker who sends more still wins a random sample, and the sample is
   harder to reason about. First-come at least means that once honest peers
   are in, a later flood cannot push them out.

3. **A discovered address must be one this node is willing to dial.**
   For `http(s)`, that means a bare origin: no credentials, path, query or
   fragment. A libp2p address must be a full multiaddr. Link-local
   (169.254.0.0/16, fe80::/10) and unspecified (0.0.0.0, ::) hosts are
   refused. The address is stored as its origin, so `http://a:1` and
   `http://a:1/` are one peer. Deduplication uses a set rather than a scan.

4. **Loopback and private ranges stay allowed.** A LAN mesh is made of
   private addresses, and every local demo and the Nostr discovery gate announce
   `127.0.0.1` nodes. Refusing them would break discovery's main use to defend
   against a relay pointing a gateway at its own host, which an operator who
   cares can prevent with `--nostr-announcer` (decision 5).

5. **An operator can name who may announce.** `--nostr-announcer <nodeId>`
   (repeatable) makes a node accept relay announcements only from those node
   ids. This is the only real answer to a flood: the budget limits the damage,
   but an attacker can still fill it first. The check runs before signature
   verification, so a flood of strangers cannot crowd out a named announcer in
   the adapter's verification queue either. With no announcer named, behaviour
   is as before. It is local policy, like `--allowed-peer` (invariant 3).

## Consequences

A flood now costs a gateway at most 64 extra public candidates per source,
instead of an unbounded list. It can still fill those 64 before honest
announcements arrive. On an open mesh, that is the remaining Sybil exposure,
and it is why ADR 0009's "not on by default anywhere" still holds.

A mesh with more than 64 nodes reachable through one discovery source will see
only the first 64 per browse. That is far beyond any deployment this POC
describes; if it stops being true, the budget becomes a flag.

Pointing a gateway at its own loopback services through an announcement is
still possible without an announcer allowlist. The request it can cause is a
mesh route (`/health`, `/v1/capabilities`, `/v1/execute`) on a bare origin,
which narrows it but does not remove it. `SECURITY.md` lists this.

What the gate still does not prove: behaviour against a real relay's rate
limits, NIP-42 auth, or partial propagation between relays. Those remain
`MESH_NOSTR_LIVE=1` only, as ADR 0009 says.

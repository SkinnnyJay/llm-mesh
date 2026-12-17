# ADR 0021 — A gossip-enabled gateway places peers from their capability records

**Status:** Accepted  
**Date:** 2026-11-04  
**Deciders:** project design  
**Related:** [ADR 0020](0020-executor-aware-placement.md), which named this as the way to take probing out of the request path

## Context

[ADR 0020](0020-executor-aware-placement.md) has a gateway learn which executors
a peer runs by asking it, once a request names a kind. That puts a round trip in
the request path the first time each peer is needed, and again every five
minutes.

Nodes running `--gossip` already publish the same claim as a signed capability
record on `mesh/1/capabilities`, with a five-minute expiry. The subscription
verifies each record before handing it on: it drops a record that has expired,
been tampered with, or names a peer id its signing key does not own. Nothing in
`mesh-node` subscribed, so every record was published and never read.

## Decision

1. **A `--gossip` node subscribes to capability records once it is listening**
   and keeps the latest one per libp2p peer id, in `mesh-node`
   (`gossiped-executors.ts`). The store holds at most 1,024 peers and drops the
   stalest, because gossip is open to the whole mesh.

2. **`peerExecutors` answers from that store first.** For a libp2p peer with a
   live record, the answer comes from memory. A peer with no record, an expired
   one, or an HTTP address is probed exactly as ADR 0020 describes.

3. **`node-core` does not change.** The gossip lookup sits behind the existing
   `peerExecutors` hook, so the probe cache, the deadline, and the
   stop-at-first-match pacing apply unchanged.

## Consequences

A record says the same thing a probe answer says, signed by the same key, so
this changes where the claim comes from and not how far it is believed. It
still only orders and skips (invariant 2), and the receiving node still
enforces.

Gossip only reaches a gateway over a connection it already has. A peer the
gateway has never connected to has sent it nothing, so the first executor-named
request to such a peer is still probed. This removes probing for peers the
gateway is already talking to, which on a long-running gateway is most of them,
not for all peers.

The `node-core` probe cache stores whatever `peerExecutors` returned for up to
five minutes. A gossiped answer can therefore be reused a little past its
record's own expiry, by at most that TTL. The effect is the same bounded
staleness ADR 0020 already accepts.

HTTP-only meshes gain nothing here; gossip is a libp2p feature.

# ADR 0020 — Placement prefers a peer that runs the requested executor

**Status:** Accepted
**Date:** 2026-08-23
**Deciders:** follows [ADR 0019](0019-multiple-executors-per-node.md), whose decision 5 deferred this

## Context

[ADR 0019](0019-multiple-executors-per-node.md) let a node run several executors
and let a request name the one it wants, and deliberately left placement alone:

> **Placement is unchanged.** `selectPeers` chooses nodes by trust profile and
> sensitivity and knows nothing about executors.

That leaves a gap the moment a request names a kind. A gateway forwards by trust
profile and sensitivity, so a request asking for `cli-agent` can be handed to a
peer that only runs `ollama`. The peer refuses, the gateway fails over, and the
client pays a round trip per wrong guess — on a mesh where the right node was in
the list the whole time. `NodeCapabilities.executors` already advertises each
node's set, so the information exists; nothing was reading it.

## Decision

1. **`PeerRef` carries `executors?: readonly string[]`** — what the peer says it
   runs. Optional, and absent means *unprobed*, which is deliberately not the
   same value as "runs nothing".

2. **`selectPeers` ranks, then narrows, after the trust filter.** Given a
   requested kind: peers known to run it come first, unprobed peers follow, and
   peers that answered without naming it are dropped. Trust still outranks
   capability — a peer running exactly the right executor is still the wrong
   place for private work, and the sensitivity filter runs first and unchanged.

3. **An unprobed peer stays eligible.** Never having asked a peer what it runs
   is not evidence it cannot serve the request. Excluding unprobed peers would
   make a mesh that has not been probed — including every peer reachable only
   through a transport with no capabilities call — fail the moment a client
   names an executor.

4. **A node learns peer executors by asking, once, lazily.** `peerExecutors` is
   an optional hook on `InProcessNodeOptions`, implemented in `mesh-node` over
   `/v1/capabilities` for HTTP peers and the equivalent libp2p protocol.
   Answers are memoised for the life of the node, in-flight promise included, so
   concurrent requests share one round trip. A node probes only when a request
   names an executor: otherwise the answer cannot change the routing. The
   fan-out is paced at eight peers at a time rather than a `Promise.all` over
   the list — with discovery on, that list is as large as the mesh, and a
   socket per peer to settle one routing question is the exhaustion this
   project refuses to build.

5. **A failed probe is remembered as unknown.** The peer stays eligible and
   routing degrades to exactly the pre-ADR behaviour — never to a peer being
   dropped because it was briefly unreachable.

## Consequences

A peer's advertised executors are a **claim**, not a fact (invariant 2). This
uses that claim for ordering and for a cheap skip, and never as a guarantee: the
receiving node still enforces its own scopes and refuses what it cannot serve,
and a gateway routes around a refusal exactly as before. The two failure modes
are bounded and benign — a peer lying that it runs a kind is refused on arrival,
and a peer lying the other way is passed over in favour of one that does.

Placement gains a network call it did not have. It is bounded to one per peer
per node lifetime and only on requests that name an executor, but it means a
slow or hanging capabilities endpoint can now delay a forward. The probe is
awaited, not raced against a deadline; if that becomes a problem the fix is a
timeout inside the `peerExecutors` implementation, which is adapter-side and
does not change this decision.

A node whose peers restart into a different executor set keeps the stale answer
until it restarts. That is the cost of not re-probing; the effect is a
suboptimal preference, not a wrong refusal, because the peer still enforces.

Superseded in part: ADR 0019 decision 5 no longer holds.

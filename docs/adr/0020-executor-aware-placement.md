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

4. **A node learns peer executors by asking, lazily.** `peerExecutors` is
   an optional hook on `InProcessNodeOptions`, implemented in `mesh-node` over
   `/v1/capabilities` for HTTP peers and the equivalent libp2p protocol.
   Concurrent requests share one in-flight probe, and an answer is reused for
   five minutes. A node probes only when a request names an executor, and only
   the peers the trust filter kept: otherwise the answer cannot change the
   routing. Probing stops at the first peer known to run the kind, since
   placement puts it ahead of every unknown peer whatever the rest would say.
   The fan-out is paced at eight peers at a time rather than a `Promise.all`
   over the list. With discovery on, that list is as large as the
   mesh, and a socket per peer to settle one routing question is the
   exhaustion this project refuses to build. The cache holds at most 1,024
   peers and drops the oldest, because discovery lets anyone announce an
   address.

5. **A failed probe is remembered as unknown.** A probe that errors or takes
   longer than one second leaves the peer eligible, and routing degrades to
   exactly the pre-ADR behaviour. A peer is never dropped because it was
   briefly unreachable. The failure is reused for 30 seconds, so a dead peer is
   not asked on every request.

6. **A capability miss is `EXECUTOR_UNAVAILABLE`.** When trusted peers exist
   and none runs the kind, the gateway refuses with `EXECUTOR_UNAVAILABLE`, not
   `POLICY_DENY`. Nothing refused the work on policy grounds, and clients
   retry the former on another node while stopping on the latter.

## Consequences

A peer's advertised executors are a **claim**, not a fact (invariant 2). This
uses that claim for ordering and for a cheap skip, and never as a guarantee: the
receiving node still enforces its own scopes and refuses what it cannot serve,
and a gateway routes around a refusal exactly as before. The two failure modes
are bounded and benign — a peer lying that it runs a kind is refused on arrival,
and a peer lying the other way is passed over in favour of one that does.

Placement gains a network call it did not have. It runs only on requests that
name an executor, at most once per peer per five minutes, and each probe is cut
off after one second. A gateway stops waiting as soon as one peer is known to
run the kind. When none is, for example on a mesh of dead peers seen for the
first time, it still waits up to a second per batch of eight before it
forwards. The libp2p
request/response helper has its own ten-second deadline, matching HTTP's
control-plane budget, so a peer that never answers cannot hold a stream open.

A peer that restarts into a different executor set keeps its old answer for up
to five minutes. The effect is a suboptimal preference, not a wrong refusal,
because the peer still enforces.

A probe in the request path is the simplest thing that works, not the end
state. Signed capability gossip (M7, `transport-libp2p`) already carries an
expiry, and
recording `executors` on `PeerRef` at discovery or gossip time would take the
probe out of the request path. That needs its own decision.

Superseded in part: ADR 0019 decision 5 no longer holds.

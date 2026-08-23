# ADR 0018 — Replay memory stays per node, and what that leaves open

**Status:** Accepted
**Date:** 2026-08-23
**Deciders:** follow-up from the capability-grants threat model

## Context

Each node keeps its own replay memory: a bounded set of `(sender, messageId)`
pairs, consulted before execution and populated after. Within one node it does
what it should — the same envelope cannot be executed twice while it is fresh.

Across nodes it does nothing. An envelope acknowledged on node A can be handed
to node B inside its expiry window and executed again, because B has never seen
that message id. Nothing about the envelope is invalid: the signature verifies,
the policy digest agrees, the expiry has not passed.

This was recorded as accepted risk when the protocol was written, at a point
where the mesh was a handful of nodes an operator ran themselves and the worst
case was paying twice for the same inference.

[ADR 0014](0014-fleet-capability-grants.md) changed the shape of the risk
without changing the mechanism. A grant makes a principal legitimate at *every*
node trusting its root — deliberately, because binding a grant to one node
would break failover. So the same envelope now replays across an entire fleet,
and each node independently concludes it is legitimate. The cost is no longer
one duplicated inference; it is one duplicated inference per node, from a
sender that is genuinely authorised.

## Decision

**Replay memory stays per node.** The alternative is shared state, and every
shape of shared state costs more than the problem.

1. **No shared replay store.** A store every node consults before executing is a
   required central service under a different name (invariant 1) and a
   synchronous dependency on the hot path of every request.
2. **No gossiped replay set.** Gossip is eventually consistent, and this needs
   to be consistent *before* execution. A replay that arrives during propagation
   is exactly the one that gets through, so the mechanism fails at the case it
   exists for.
3. **The expiry window is the bound.** An envelope is replayable for as long as
   it is valid — 60 seconds by default in `mesh-client`. Shortening that window
   narrows the exposure without any coordination, and operators handling
   expensive work should.
4. **Say so plainly instead.** This is a documented property of the protocol,
   listed in SECURITY.md rather than left for someone to discover.

## Consequences

- A sender holding a valid envelope can have it executed once per node in the
  mesh, inside its expiry window, and every node is behaving correctly. Grants
  bound *who* can do this to principals a root vouched for; they do not bound
  the count.
- The blast radius scales with fleet size, which is the part worth watching. A
  two-node fleet duplicates once; a fifty-node fleet duplicates fifty times.
- Nothing here affects the north-star demo. Failover installs a checkpoint that
  carries the dead node's `consumedMessages`, so the replacement refuses the
  turns its predecessor already acknowledged. Duplication across nodes needs a
  *sender* replaying deliberately, not a mesh recovering.
- A future protocol version could bind an envelope to an intended node — an
  audience field — and refuse it elsewhere. That would also break the gateway
  handover the failover demo depends on, which is why it is not being done now
  rather than being overlooked.

## Rejected alternatives

- **A shared replay store.** See decision 1. It is the central service this
  project exists without.
- **Gossiping consumed message ids.** See decision 2. Eventually consistent is
  the wrong consistency for a pre-execution check, and it adds a channel an
  adversary can flood with fabricated ids.
- **An audience field on the envelope.** Correct for a mesh that never forwards,
  and incompatible with one that does: a gateway hands a peer the client's
  original envelope, so an audience naming the gateway would be refused by the
  worker that actually runs the work. Same reasoning that kept an audience out
  of the capability grant.
- **Shortening the default expiry unilaterally.** A shorter window is a real
  mitigation and a real usability cost — a client on a slow link would see
  spurious `EXPIRED` refusals. It belongs to the operator, so it is documented
  as a knob rather than tightened by fiat.

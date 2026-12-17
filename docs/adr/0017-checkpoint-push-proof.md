# ADR 0017 — Proving who pushed a checkpoint

**Status:** Accepted  
**Date:** 2026-08-22  
**Deciders:** project design  
**Related:** [ADR 0014](0014-fleet-capability-grants.md)

## Context

`POST /v1/sessions/rehydrate` takes session state from anyone who can reach it.
`verifyCheckpoint` (`packages/node-core/src/checkpoint.ts`) proves the record was *created* by
the key it names and not altered since. It proves nothing about who delivered it, and those are
different questions — a checkpoint is a signed document, and a signed document can be copied.

The consequences are worse than "a stranger writes a session", because the guards that look like
they cover this are conditioned on already having the session:

```ts
if (current !== null && current.policyDigest !== checkpoint.policyDigest) …  // :109
if (current !== null && current.version >= checkpoint.version) …             // :117
```

On a node that has never seen the session, `current === null` and **both are skipped**. The
checkpoint is adopted whole, and its `consumedMessages` are seeded into this node's replay
memory (`:137`). So a captured checkpoint replayed across a fleet plants a transcript on every
node *and* pre-consumes message ids, which suppresses the legitimate messages that would carry
them. The delivery path, not the document, is the hole.

ADR 0014 cut the `checkpointPush` grant scope for exactly this reason: a credential presented
over an unauthenticated channel is a bearer token, and handing one to a peer would have let that
peer replay it at every node trusting the same root. Authorizing this route needs proof of
possession first, which is what this ADR adds.

## Decision

Add an optional **`CheckpointPushProof`**: a short-lived record the *pusher* signs with its own
key, sent alongside the checkpoint.

1. **It binds the delivery, not the document.** The proof covers `sessionId`, a SHA-256 digest of
   the checkpoint's canonical bytes, a nonce, and an expiry. A receiver recomputes the digest
   from the checkpoint it was actually handed, so a proof cannot be moved onto a different one.

2. **Pusher and issuer are different principals, and both are checked.** A gateway pushes a
   checkpoint it *fetched* from a third node, so requiring `pusher === issuer` would break
   failover — this is what broke the first draft of the grant scope. The checkpoint's own
   signature answers "who wrote this"; the proof answers "who handed it to me". Authorization
   applies to both: `allowedCheckpointIssuers` still gates the author, and `deniedSenders` now
   gates the deliverer as well as the author.

3. **Replay is refused through the memory the node already has.** The nonce is consumed in
   `ReplayMemory` under a reserved sender key, so a proof works once, expiry bounds how long a
   captured one is worth capturing, and no new store is introduced.

4. **Optional on the wire, required by configuration.** The rehydrate body becomes
   `{ checkpoint, proof? }`, with a bare checkpoint still accepted, so a mixed-version fleet
   keeps working. A proof that *is* present is always verified — presenting a bad one is worse
   than presenting none. `--require-checkpoint-proof` makes a missing proof a refusal, and
   `mesh-node doctor` reports a reachable node that has not turned it on.

5. **The `checkpointPush` grant scope is read only with a proof.** On a node with both
   `--grant-root` and `--require-checkpoint-proof`, the pusher must also present a grant that
   carries the scope. Enabling grants alone does not gate pushes, so it cannot break failover.

## Consequences

- A captured checkpoint is no longer replayable: without the pusher's key, it cannot be
  delivered anywhere that requires a proof, and a proof cannot be re-used or re-pointed.
- **The default is still open.** Off by default keeps existing fleets working, which means the
  attack above remains available until an operator sets the flag or the existing non-loopback
  guard (`--allowed-issuer` / `--allow-open-rehydrate`) stops them. `doctor` says so rather than
  leaving it to be discovered.
- **It authenticates a connection, not an intent.** A node authorised to push checkpoints can
  still push a bad one; version monotonicity and the policy-digest match remain the defences
  against a stale or mismatched record — and remain conditional on already holding the session,
  which this ADR does not change.
- The proof costs one Ed25519 sign per push and one verify per receive, on a route that already
  verifies a checkpoint signature.
- Both transports carry the same optional field, and the libp2p wrapper is made `.strict()` so a
  proof sent to a node that does not understand it fails closed rather than being silently
  dropped.

## Rejected alternatives

- **Requiring `pusher === issuer`.** Simplest rule, and it forbids the gateway handover that the
  failover demo depends on.
- **A bearer token on the route** (as `checkpointToken` does for export). It is symmetric with
  what already exists, and it is a shared secret every authorised pusher can leak to any of the
  others — the property this ADR exists to avoid.
- **Signing the checkpoint again as the pusher.** Would require re-signing a document this node
  did not author, conflating authorship with delivery in exactly the way §2 separates.
- **Making the proof mandatory now.** Correct destination, and it would break every existing
  deployment on upgrade with no migration path, since the pusher is a peer the operator may not
  control.
- **A dedicated nonce store.** More precise, and a second thing to bound and expire when
  `ReplayMemory` already does that and is already reached from this path.

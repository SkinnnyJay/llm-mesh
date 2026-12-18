# ADR 0024 — Replay memory is a claim, and an envelope's lifetime is bounded

**Status:** Accepted  
**Date:** 2026-11-04  
**Deciders:** project design  
**Related:** [ADR 0018](0018-replay-memory-is-per-node.md), which scoped replay memory to one node

## Context

Replay protection rests on two calls. Admission asks `ReplayMemory.has`
early, as a cheap reject. Much later, after the rate limit and the in-flight
cap, the node calls `remember` to record the message id. Between the two are
several awaits, including signature verification.

Writing hostile-load tests turned up three problems with that
arrangement:

1. **Concurrent copies all executed.** Twenty copies of one signed envelope,
   sent at once to one node, ran twenty times. Every copy passed `has` before
   any of them reached `remember`.
2. **Checkpoint push proofs had the same gap.** Ten concurrent pushes of one
   proof were all accepted, so the "a proof works exactly once" guarantee from
   ADR 0017 did not hold under concurrency.
3. **Nothing bounded an envelope's lifetime.** Replay memory has to hold a
   message id until its envelope expires. An envelope valid until 2099 holds a
   SQLite row until 2099. The in-memory store, which evicted its oldest entry
   when full, could be flushed by a burst of fresh envelopes from throwaway
   keys, after which a still-valid victim envelope would replay.

## Decision

1. **`remember` is a claim.** It checks and writes in one atomic step and
   resolves `false` when a live entry already existed. Both call sites refuse
   with `REPLAY` on `false`. `has` stays as the early reject; it no longer
   decides anything on its own. The memory store does the check and write in
   one turn of the event loop. The SQLite store does it in one better-sqlite3
   transaction. The node claims after the rate limit and in-flight cap, so a
   request refused for volume has not used up its id and can be retried.

2. **A live entry is extended, never shortened.** Re-recording an id with an
   earlier expiry, as checkpoint adoption can, must not reopen its replay
   window. The old SQLite `INSERT OR REPLACE` did shorten it.

3. **`remember` must report the claim.** The port returns `Promise<boolean>`.
   An earlier draft treated `undefined` as a fresh claim for older stores, but
   such a store keeps the race silently, so it now fails to compile instead.

4. **An envelope lives at most 10 minutes** (`MAX_ENVELOPE_LIFETIME_MS`), and
   **its `issuedAtMs` may be at most 60 seconds ahead** of the receiving
   node's clock (`ENVELOPE_CLOCK_SKEW_MS`, the same allowance grants get).
   An envelope must also expire after it is issued, as every other signed
   record already must. All three refusals are `POLICY_DENY` and run before
   the replay check, so they cost nothing. This is a wire rule: another implementation must apply it to
   interoperate (invariant 10).

5. **Adopted expiries are capped too.** A checkpoint carries the issuer's
   consumed message ids with their expiries. Because an entry is never
   shortened, an expiry past `now + skew + lifetime` would hold a row for as
   long as it says, so adoption clamps it to that bound.

## Consequences

Replay memory now holds an id for at most 10 minutes plus skew.

Clients in this repository send 60-second envelopes and are unaffected.
`client-core` now throws when `expiresInMs` is above 10 minutes, so a caller
learns that at construction instead of from every request failing.

A node whose clock runs more than a minute behind its clients refuses their
envelopes as not yet valid. That is the same operational cost grants already
carry, and the message names the cause.

## Update, 2026-12-17: a full store refuses instead of evicting

The in-memory store no longer evicts a live entry. When it holds
`maxEntries` live ids, `remember` throws `ReplayMemoryFullError` for a new id
(an expired id is dropped first, and a live id can still be extended). The
node answers `RESOURCE_EXCEEDED` ("node is not accepting new requests"),
logs a `request.denied` warning with reason `replay.full`, and refuses a
checkpoint push or rehydration the same way, because adopting consumed ids it
cannot hold would reopen their replay window. A node under such a flood
refuses new work until entries expire, at most 10 minutes plus skew. That is
a denial of service the attacker pays for with signed envelopes, and it
stays bounded, where evicting would have turned it into double execution.

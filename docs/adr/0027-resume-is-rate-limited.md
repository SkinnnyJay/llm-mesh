# ADR 0027 — A resume passes the sender's rate limit

**Status:** Accepted  
**Date:** 2026-12-17  
**Deciders:** project design  
**Related:** [ADR 0024](0024-replay-claims-and-envelope-lifetime.md), [ADR 0001](0001-protocol-wire-invariants.md)

## Context

A client that lost its stream resumes by sending the same signed envelope with
a cursor (`Last-Event-ID` over HTTP, `resumeFromSequence` over libp2p). The
node recognises the request id and sender in its cached history, skips the
replay check, and serves the cached events after the cursor.

That branch returned before any per-sender gate ran. An envelope in someone
else's hands, such as one captured on a plain-HTTP link, could pull the cached
output again and again until the envelope expired, which is at most ten
minutes. Nothing counted those requests.

## Decision

A resume is counted against the same per-sender rate limit as any other
request, after admission has verified the signature. It still does not claim
the message id, because the original request already did.

## Consequences

A client resuming more often than `maxRequestsPerMinutePerSender` allows now
gets `RESOURCE_EXCEEDED`, as it would for new requests.

A resume still is not a fresh signature. The envelope bytes are a bearer
credential for the cached output until they expire. Requiring a new signed
envelope per resume would remove that, but a failover node refuses the
original message id as already consumed (ADR 0024), so a new id there would
run the request a second time. That needs its own design and is left open.

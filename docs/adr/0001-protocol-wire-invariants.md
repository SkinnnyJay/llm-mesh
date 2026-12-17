# ADR 0001 — Protocol wire invariants (transport-independent)

**Status:** Accepted  
**Date:** 2026-07-25  
**Deciders:** project design

## Context

HTTP/SSE is the first transport, and libp2p is meant to follow. If stream resume, acknowledgements, checkpoints, replay, and policy binding were invented ad hoc inside the Fastify and SQLite code, HTTP would become the accidental architecture and the kill-node demo would fail.

## Decision

The following invariants hold for every transport and every store. An implementation may run in-process, but it must not contradict them.

### 1. Authenticated work unit

Every execution request is a signed envelope (JCS canonical bytes + Ed25519) that binds at least:

- `protocol` version  
- `messageId`, `nonce`, `issuedAtMs`, `expiresAtMs`  
- `sender` node/client identity  
- `sessionId`, `requestId` / idempotency key  
- `policyDigest` (hash of the effective `DataPolicy` / trust profile ids)  
- payload type + payload  

Unknown **required** fields → reject. Unknown **optional** extensions → ignore. Schemas are `.strict()` at security boundaries.

### 2. Replay

Replay rejection is **durable** and checked **before** executor work:

- Keyed by `(sender, messageId)` and/or idempotency key  
- Survives process restart (SQLite; memory only acceptable in tests)  
- Same idempotency key returns the same terminal outcome when supported  

### 3. Stream events (not per-token app signatures)

Do not app-sign every token.

Stream events MUST include:

- `requestId`  
- monotonic `sequence` (uint, starting at 0)  
- `type` discriminated union (`accepted` | `token` | `usage` | `checkpoint` | `completed` | `failed` | …)  

Integrity of the stream = sequence discipline + authenticated channel (TLS/HTTP now; Noise/libp2p later).

### 4. Acknowledgement cursor + resume

To satisfy “no duplicated acknowledged tokens”:

- Client maintains `lastAckedSequence` (journal)  
- Reconnect/resume sends `Last-Event-ID` / `resumeFromSequence = lastAckedSequence`  
- Server MUST not re-emit events with `sequence <= lastAckedSequence`  
- Duplicate delivery of unacked events is allowed; client dedupes by sequence  
- The in-process harness implements the same cursor API even without HTTP headers  

### 5. Checkpoint contents (portable session, not KV-cache)

A signed checkpoint is **portable semantic state**, not executor KV-cache.

MUST include:

- `sessionId`, `sessionVersion`, `parentCheckpointDigest`  
- `policyDigest` (must not weaken vs prior; reject if weaker)  
- summary and/or recent message window sufficient to continue the conversation  
- writer identity + signature + timestamps  
- artifact refs (optional)  

MUST NOT claim cross-node KV-cache portability in this version.

Successful failover = continue conversation facts under the same `policyDigest`, not bit-identical model internal state.

### 6. Policy continuity

- `policyDigest` is computed over a canonical policy document  
- Failover / rehydration MUST reject checkpoints that weaken policy vs the session’s established digest  
- Local deny always wins over bundle advice  

### 7. Cancellation and backpressure

- Every run accepts `AbortSignal` (or transport cancel)  
- Cancel propagates to executor; resources released  
- Streams are bounded; producers honor backpressure  
- Idle timeouts are explicit  

### 8. Transport independence

`PeerTransport` carries the above messages. HTTP/SSE is one adapter. libp2p later must pass the same contract suite. Domain/node-core MUST NOT assume Fastify types or HTTP headers beyond what the transport adapter maps into domain resume/cancel primitives.

## Consequences

- Schemas and the in-process harness follow these invariants, even when persistence is in memory.
- SQLite stores replay keys, sessions and checkpoints. HTTP maps resume headers to the domain cursor.
- Goldens and the compatibility matrix extend this base rather than redefine it.
- Dropped-node tests assert policy digest continuity and acknowledgement-cursor dedupe.  

## Rejected alternatives

- Inventing resume semantics only inside SSE code  
- Treating checkpoints as full executor memory dumps  
- Per-token signatures as the default integrity mechanism  

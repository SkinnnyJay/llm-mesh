# ADR 0028 — A session belongs to the sender that opened it

**Status:** Accepted  
**Date:** 2026-12-17  
**Deciders:** project design  
**Related:** [ADR 0017](0017-checkpoint-push-proof.md), [ADR 0001](0001-protocol-wire-invariants.md)

## Context

A session is named by a `sessionId` the sender chooses. The node loaded the
stored transcript for that id and passed it to the executor as history without
asking who the sender was. Any sender that learned an id, which appears in logs
and in checkpoints, could send a validly signed envelope on it and get the
owner's earlier turns in the executor's context, and could append turns of its
own to the owner's transcript.

## Decision

1. The first turn of a session records its sender as `ownerNodeId` on the
   `SessionRecord`. Later turns keep it.
2. A node refuses a request on a session whose owner is a different sender with
   `POLICY_DENY` ("session belongs to another sender"), before the executor
   sees any history. The denial is logged with reason `session.owner`.
3. A checkpoint carries `ownerNodeId`, an optional signed field. Rehydration
   stores it on the record, so the owner keeps the session when it fails over to
   another node, and refuses a checkpoint whose owner differs from the one the
   node already holds. The policy digest rules are unchanged.
4. `ownerNodeId` is optional. A record or checkpoint without one is unowned and
   the first sender to write it becomes its owner. SQLite databases gain a
   nullable `owner_node_id` column when they are opened.

## Consequences

A client that signs with a new key per request, as `mesh-client` does without
`--state-dir`, can no longer continue a session across calls. Multi-turn use
needs a persistent key, and the CLI and docs now say so.

The checkpoint wire format gains one optional field. A node that predates it
rejects a checkpoint that carries it, because checkpoints are strict, so
fail-over between mixed versions needs both nodes upgraded. Another
implementation of the format must carry the field to keep ownership across a
handover (invariant 10).

Sessions written before this change stay unowned until their next turn, so they
are open to takeover once. Exporting a checkpoint is still governed by the
`checkpointExport` policy and not by ownership, so an operator who sets it to
`open` shares transcripts with any caller.

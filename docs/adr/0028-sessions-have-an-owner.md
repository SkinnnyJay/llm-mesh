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
4. `ownerNodeId` is optional on the wire and in storage, so old records and
   checkpoints still load. A session is new only when the node holds no record
   of it: the first sender then becomes its owner. A stored session that has no
   owner (written before this change, or rehydrated from a checkpoint without
   one) is **refused to every sender** with `POLICY_DENY` ("session has no
   recorded owner"), logged as `session.owner`. The record does not say who
   wrote it, so no rule short of an operator's word could pick the right
   sender. SQLite databases gain a nullable `owner_node_id` column when they
   are opened; existing rows keep it `NULL`.
5. An operator adopts a legacy session explicitly, with the node stopped:
   `sqlite3 <data-dir>/sessions.sqlite "UPDATE sessions SET owner_node_id = '<sender node id>' WHERE session_id = '<session id>' AND owner_node_id IS NULL"`.
   The sender node id is the `sender` field of that client's envelopes
   (`mesh-client` prints it with `--state-dir`). Sessions the operator does not
   adopt stay unreadable and can be abandoned by using a new session id.

## Consequences

A client that signs with a new key per request, as `mesh-client` does without
`--state-dir`, can no longer continue a session across calls. Multi-turn use
needs a persistent key, and the CLI and docs now say so.

The checkpoint wire format gains one optional field. A node that predates it
rejects a checkpoint that carries it, because checkpoints are strict, so
fail-over between mixed versions needs both nodes upgraded. A node that has this
change names the unrecognized field when it refuses such a checkpoint ("invalid
checkpoint: unrecognized field ... upgrade this node"); a node that predates it
can only answer `SCHEMA_INVALID` ("invalid checkpoint"), and no later release
can change that. Upgrade every node that may receive a checkpoint before any
upgraded node issues one: a checkpoint from an old node loads on a new node, but
not the reverse. In a rolling upgrade, failover from an upgraded node to a node
not yet upgraded fails until that node is upgraded. Another
implementation of the format must carry the field to keep ownership across a
handover (invariant 10).

Sessions written before this change cannot be continued until an operator
adopts them (decision 5), which costs one command per session that matters and
nothing for the rest. A node that fails over a legacy session by checkpoint
installs it unowned and refuses it the same way. Exporting a checkpoint is still
governed by the `checkpointExport` policy and not by ownership, so an operator
who sets it to `open` shares transcripts with any caller.

# ADR 0019 — A node may run several executors, and a request names the one it wants

**Status:** Accepted (decision 5 superseded by ADR 0020)  
**Date:** 2026-08-23  
**Related:** [ADR 0014](0014-fleet-capability-grants.md)

## Context

A node runs exactly one executor. `InProcessNodeOptions` takes `executor` and a
single `executorKind`, `--executor` accepts one value, and
`toolExecutingExecutor` is one boolean about that one executor.

Two things in the protocol have always disagreed with that. `NodeCapabilities`
advertises `executors` as an array, and a capability grant scopes `executors` as
an array: so a grant naming `["ollama", "cli-agent"]` reads as a choice, when
in practice a node matches at most one element and the rest are inert. The wire
format has been describing a node that could not exist.

The shape people actually want is one machine with a GPU offering both a text
model and a tool-executing agent, with the second reachable only deliberately.
Running two processes works and costs two data directories, two identities, two
ports, and a session that cannot move between them.

## Decision

A node holds a **set** of executors, one of them the default, and a request may
name the kind it wants.

1. **The requested kind travels inside the signed payload.** `ChatRequestPayload`
   gains an optional `executor` field, so `policyDigest` covers it and a peer in
   the path cannot rewrite which executor a prompt reaches. Absent means the
   node's default. The alternative, inferring the executor from the prompt,
   would make reaching a shell-capable executor an accident rather than a
   request, and there is no model selector on the wire to infer from anyway.

2. **On a node offering several, a tool-executing executor is never the default.**
   It is reachable there only when a request names it, mirroring the rule that
   `"*"` in a grant scope refuses one. A node that runs both a text model and an
   agent must not let an unqualified prompt land on the agent.

   **A node offering only one executor is the exception, because configuring it
   is naming it.** `--executor cli-agent` on its own is an operator making
   exactly the deliberate choice this rule exists to require, and it is a
   supported setup ([ADR 0011](0011-cli-agent-executor.md)) guarded by the
   loopback rule and `--allow-cli-agent-public`. Forbidding it would break a
   working configuration in the name of protecting it.

3. **The grant scope is checked against the requested kind, not the node's.**
   This is the change that makes the array in a grant mean what it looks like:
   `["ollama"]` now denies a request that asks for `cli-agent` on a node running
   both, rather than being satisfied by whichever single executor the node
   happened to have.

4. **A node refuses a kind it does not run.** It does not substitute. Running a
   prompt on a different executor than the one asked for is exactly the quiet
   surprise this project avoids elsewhere, and a caller that does not care
   simply names nothing.

5. **Placement is unchanged.** `selectPeers` chooses nodes by trust profile and
   sensitivity and knows nothing about executors. Capabilities already advertise
   the set, so a gateway could one day prefer a peer that runs the requested
   kind; that is a separate change and this one does not need it.

   *Superseded by [ADR 0020](0020-executor-aware-placement.md), which made that
   separate change.*

## Consequences

- A node can be started with `--executor ollama --executor cli-agent`. The first
  named that is not tool-executing is the default. Naming *several* that are all
  tool-executing leaves the node with no default, which is a startup error
  rather than a node that refuses every unqualified request at runtime; naming
  one is the single-executor case above and stays supported.
- `NodeCapabilities.executors` becomes the truth rather than a one-element list,
  which is what it always claimed to be.
- **A request naming an executor is only meaningful to a node that understands
  the field.** A node predating this refuses the envelope outright, because
  `ChatRequestPayloadSchema` is strict: the same upgrade ordering ADR 0014
  documented for the grant field, and the same fix: upgrade nodes before clients
  start naming executors.
- The single-executor case is untouched. One `--executor` behaves exactly as it
  did, including `--allow-cli-agent-public` for a node that is only an agent.
- Nothing here lets one request use two executors, and nothing routes between
  them by cost, load, or capability. A request names one kind or takes the
  default.

## Rejected alternatives

- **Inferring the executor from the prompt.** Reaching a shell-capable executor
  would become a function of phrasing. Refused on the same grounds as decision 2.
- **A model selector instead of an executor kind.** Closer to what a user thinks
  about, and it makes the node's mapping from model to executor a hidden policy
  the client cannot see or a grant express. `models` was already cut from grant
  scopes for the related reason that no model selector exists on the wire.
- **An unsigned executor hint outside the payload.** Cheaper, and it would let a
  peer in the path redirect a prompt to a different executor without breaking a
  signature: the precise property that placement and admission exist to deny.
- **Running one process per executor.** Works today, and costs a data directory,
  an identity, a port, and the ability for a session to move between them.
- **Letting the node substitute a different executor.** Convenient, and it means
  a caller cannot tell what ran their prompt.

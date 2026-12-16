# ADR 0014 — Fleet capability grants, and what a credential may bind to

**Status:** Accepted
**Date:** 2026-08-22
**Deciders:** project design + adversarial product/security review

## Context

`admitEnvelope` proves *who sent this*: the node id is re-derived from the sender's public key,
the Ed25519 signature covers JCS-canonical bytes, and expiry, replay, and `policyDigest` are all
checked before execution. It never asks whether that sender may spend this node's GPU. On any
reachable bind address, a stranger who can produce a well-formed signed envelope gets inference.

The two authorization controls that exist are static per-node lists: `allowedCheckpointIssuers`,
and `allowedPeers` — which [ADR 0005](0005-libp2p-peer-allowlist.md) is careful to describe as
reachability, not authorization. Both mean that adding one fleet member is an edit on every
other node. That is the part that does not scale, and it is why operators reach for the
all-or-nothing escape hatch instead: `scripts/chaos-local-mesh.sh` opens
`--allow-cli-agent-public` wholesale because the client and gateway identities are not the
node's own.

The obvious wrong answer is a hosted issuer or a membership registry every node checks against.
That is invariant 1 wearing a different hat, plus a single point at which a whole mesh can be
locked out or enumerated.

There is a second, subtler wrong answer worth naming because the first draft of the design fell
into it: treating a credential as interchangeable with an allowlist entry. A static list is
per-node configuration an attacker cannot obtain or move. A credential travels, and anything it
authorizes it authorizes *wherever it is presented*.

## Decision

Adopt **fleet capability grants**: root-signed, scoped, expiring credentials, verified offline.

1. **Owned fleet only.** This admits principals an operator's own root key has vouched for.
   Sybil resistance, cost-to-attack (proof of work, stake, payment), and open permissionless
   admission are deliberately *not* addressed. `docs/LIMITATIONS.md` rules out token and global
   consensus regardless, and in a fleet where one key vouches for every member, a root signature
   is both cheaper and stronger than proof of burn.

2. **A grant is carried inside `SignableEnvelopeSchema`**, not beside it. The envelope signature
   therefore covers the grant, so it cannot be stripped; admission requires
   `grant.subjectPublicKey === envelope.senderPublicKey`, so it cannot be transplanted onto
   another principal's envelope. Verification is offline: no lookup, no round trip, no service.

3. **A credential binds on full public keys, never on a `NodeId`. This is a protocol-wide rule.**
   [ADR 0002](0002-peerid-nodeid-binding.md) fixes `NodeId = "node_" + sha256(publicKey)[:16]` —
   truncated to 128 bits, a ~2^64 birthday bound. That is adequate for *naming* a peer and
   inadequate for *authorizing* one: an adversary who found a second key colliding on a node id
   would inherit that node id's rights. Naming and authorizing are different jobs and may not
   share an identifier width. Trusted roots are likewise configured as public keys.

4. **No Zod `.default()` in any signed schema. Also a protocol-wide rule.** Defaults are applied
   at parse time, and `admission.ts` canonicalizes the parse *output*, so a field the signer
   omitted would be re-canonicalized with a value they never signed and the signature would
   fail. `SignableEnvelopeSchema` escapes this today only because `payload` is typed
   `z.unknown()`, which keeps `DataPolicySchema`'s `sensitivity` default from being applied at
   envelope level. New signed records have no such escape hatch: fields are required, or
   optional with no default.

5. **Revocation is expiry, and renewal is a file copy — never a service.** A grant is minted
   offline by the operator holding the root key. Nothing in the mesh may acquire a runtime
   dependency on an issuing endpoint, because that endpoint would be the required central
   service invariant 1 forbids. The verifier independently caps grant lifetime, so a
   mis-scripted issuer cannot mint an effectively immortal credential.

6. **A local deny beats any valid grant** (invariant 3), and applies whether or not grant
   enforcement is switched on. With expiry as the only fleet-wide revocation, the local deny is
   the *only* immediate cutoff; a deny that did nothing until grants were enabled would be the
   decorative control ADR 0005 refuses.

7. **Off by default, and never decorative.** No trusted roots configured means grants are
   ignored and behaviour is byte-identical to today. Roots configured means a missing grant is a
   denial. A malformed root is a startup error, not an ignored line.

8. **No delegation or attenuation chains.** `forwardToEligiblePeers` hands a peer the *original*
   client envelope, so a gateway never speaks on a client's behalf and there is no delegation
   step to attenuate. A caveat language and a chain verifier would be bought for a topology that
   does not exist. **Explicitly revisitable** if one appears.

9. **Grants do not feed `allowedPeers`.** ADR 0005 is a reachability control; conflating it with
   authorization is the anti-pattern that ADR exists to warn about. Not without a new ADR.

## Consequences

- Adding a fleet member becomes one signature and zero edits on any other node. Removing one is
  immediate via the local deny, or within one TTL by ceasing to reissue.
- **The tool-executing gate is deliberately weakened.** Today it is `sender === localNodeId`, a
  same-key proof. It becomes a delegated credential naming the executor kind. That is the point
  — it is what replaces the all-or-nothing `--allow-cli-agent-public` hatch — but a delegated
  credential is strictly weaker than proof of the key itself, and saying otherwise would be the
  "signed claim = enforced behaviour" collapse this project forbids. The local sender keeps its
  same-key path via an explicit self-exemption.
- **A wildcard scope is defined against a closed enum**, not against a local boolean, so a future
  tool-executing executor whose operator forgets to set a flag is not silently admitted by every
  wildcard grant already issued in the fleet. Fail closed.
- **Root key compromise is total** until every node's configured roots are edited. There is no
  revocation feed and no key hierarchy. This is the accepted cost of having no central service.
- **A stolen principal key is usable for the full TTL.** Making the client identity persistent —
  a prerequisite, since `mesh-client` currently mints a throwaway keypair per invocation — turns
  that key into a durable theft target it was not before.
- **Mixed-version rollout depends on a peer that refuses being routed around**, which is why
  that fix shipped first and separately: a node predating the optional `grant` field
  rejects the envelope with 400 `SCHEMA_INVALID`, and before that fix one such peer at the head
  of the candidate list killed the request instead of failing over.
- **Checkpoint push is not covered.** The rehydrate route is unauthenticated, and a first-seen
  session skips both the policy-digest and version-monotonicity checks, so a grant presented
  there would be a transferable bearer credential rather than a consolidation of
  `allowedCheckpointIssuers`. The scope boolean is reserved in the format so nothing needs
  re-signing later; authorizing that route needs connection-level proof of possession first.
- **Nothing here bounds resource use.** Grants make the execution queue *owned*, which is what a
  per-sender quota needs in order to mean anything, but the concurrency cap remains global.

Later decisions changed two of these: [ADR 0017](0017-checkpoint-push-proof.md)
added proof of possession, so the push scope is now read, and per-sender
concurrency and rate limits now bound resource use.

## Rejected alternatives

- **A hosted issuer, membership registry, or grant-renewal endpoint.** Convenient, and a
  required central service in everything but name (invariant 1). Renewal stays a file copy.
- **Per-node authorized-sender lists.** The purest reading of "trust is local", and it fails the
  requirement that motivated this ADR: N nodes × M principals, re-edited on every expiry. Kept
  only as the local deny backstop, where locality is the whole point.
- **Binding credentials to `NodeId`s.** See decision 3. It would have been shorter on the wire
  and would have made a 128-bit truncated digest load-bearing for authorization.
- **An audience or nonce field in the grant.** Would bind a grant to one node and break failover
  by construction, since peers receive the original envelope. The cost — a grant is valid at
  every node trusting its root — is accepted under decision 1.
- **A new `UNAUTHORIZED` error code.** Would break older clients parsing `MeshErrorCodeSchema`
  strictly, for no signal the existing codes and structured logs do not carry.
- **Cost-to-attack admission (proof of work, stake, payment).** The right answer for an open
  permissionless mesh and the wrong one for an owned fleet, where sybil does not exist.

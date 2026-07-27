# ADR 0005 — libp2p peer allowlist: reachability, not authorization

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design + M7 (production P2P hardening)  

## Context

ADR 0002 bound the libp2p `PeerId` to the mesh `NodeId` through one Ed25519 seed and left the actual gating open: "the check itself is deferred until a caller needs it." M7 needs it. A node with a libp2p listener currently answers a Noise handshake from anyone who can route a TCP packet to it, and dials any multiaddr its operator (or a future discovery source) hands it.

There is an obvious wrong version of this feature: an allowlist that operators read as "only these peers can get work done here." Admission — signature, replay, expiry, policy — is what actually decides that, and it does so per envelope, not per connection. A connection-level list also cannot say anything about who is *behind* a relay, and it is unenforceable the moment a peer id it trusts is compromised.

## Decision

Ship an **optional, local, empty-by-default** allowlist on the libp2p transport, and describe it as a reachability control.

- `createLibp2pPeerTransport({ allowedPeers })` takes peer ids (`12D3Koo…`) or multiaddrs carrying `/p2p/<peerId>`; entries are normalised to peer ids, and an entry that names no peer is a startup error rather than an ignored line.
- When the list is non-empty the transport installs a libp2p `ConnectionGater` that denies `denyDialPeer`, `denyOutboundEncryptedConnection`, and `denyInboundEncryptedConnection` for peers outside it. Both directions, because a node that refuses to dial strangers but answers every stranger who dials it has not reduced its exposure.
- When the list is empty the connection layer behaves exactly as before. Defaults do not change under an operator's feet.
- Surface: `mesh-node start --allowed-peer <multiaddr-or-peerId>` (repeatable) or `MESH_ALLOWED_PEERS` (comma separated).
- An allowlist without a libp2p listener is a **startup error**, not a no-op. A security control that quietly does nothing is worse than an absent one.
- The list gates libp2p only. HTTP peers are already an explicit `--peer` / `--public-peer` decision, and adding a second, differently-shaped list for them would invite the belief that one of them is the security boundary.

## Consequences

- An operator running a fixed set of owned nodes can pin them: unknown peers get no stream, no protocol negotiation, and no prompt bytes.
- **It is not an authorization boundary.** A gated connection still goes through full admission; an allowlisted connection gets no shortcut. Nothing in placement or trust reads the list — an allowlisted peer is not thereby `owned`.
- The list is per node and local (invariant 3). There is no distribution mechanism, no revocation feed, and no bundle format.
- Gating happens after the Noise handshake for inbound connections, because that is when the remote peer id is first known. A denied peer therefore still costs a TCP connection and a handshake; the allowlist is not a DoS defence.
- Relayed and future DHT-discovered peers are gated by the same list. A relay in the middle is itself a peer id that has to be listed.

## Rejected alternatives

- **Allowlisting `NodeId`s instead of `PeerId`s.** The connection layer only learns a peer id; mapping is one-way (ADR 0002), so a node id list could not be checked before the first envelope arrives — which is exactly the moment the gate exists for.
- **Denying dials only.** Half a control, and the half that matters less: an exposed listener is the reachable surface.
- **Defaulting the list to the configured `--peer` set.** Convenient, and wrong: it would silently turn every peer-list edit into a firewall edit, and it would break a gateway that expects clients to dial in.
- **A deny list.** Enumerating the internet is not a design.

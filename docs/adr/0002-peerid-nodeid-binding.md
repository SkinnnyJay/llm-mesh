# ADR 0002 — PeerId ↔ NodeId binding via a shared Ed25519 seed

**Status:** Accepted
**Date:** 2026-07-26
**Deciders:** project design + G1 of `docs/superpowers/plans/2026-07-26-close-honest-gaps.md`

## Context

A mesh node already has one stable identity: the 32-byte Ed25519 seed in `identity.json`, from which `@mesh/identity` derives the signing key and `NodeId`. Envelopes, checkpoints, and release manifests are signed with that key.

The libp2p transport introduces a *second* name for the same process: the `PeerId` embedded in its dialable multiaddr. Left alone, libp2p generates a fresh key at startup, so:

- the `PeerId` changes on every restart, breaking static peer lists and reconnects;
- there is no verifiable relationship between "the node that signed this checkpoint" and "the peer that served it", so connection-level allowlists could not reuse trust decisions made about `NodeId`s.

## Decision

**One key, two encodings.** The `identity.json` seed is also the libp2p host key seed.

1. `loadOrCreateIdentitySeed(identityPath)` in `@mesh/identity` is the single source of the 32 bytes. `loadOrCreateIdentity` builds the signing identity from it; the libp2p adapter builds the host key from it.
2. `createLibp2pPrivateKeyFromSeed(seed)` (adapter, `@libp2p/crypto` `generateKeyPairFromSeed("Ed25519", …)`) turns the same seed into the libp2p private key handed to `createLibp2p({ privateKey })`.
3. Therefore both names are deterministic functions of the same Ed25519 public key:
   - `NodeId = "node_" + sha256(rawPublicKey).hex.slice(0, 32)` (16 bytes, hex)
   - `PeerId = ` libp2p's identity-multihash of the protobuf-encoded same public key, base58btc (`12D3Koo…`)
4. `peerIdFromSeed(seed)` is the documented mapping helper. There is no reverse mapping: both are one-way digests of the public key, so a peer that wants to be recognised presents its public key (already carried in signed envelopes and checkpoints) and the verifier recomputes both names.

Consequences for the transport: `createLibp2pPeerTransport({ seed | privateKey | identityPath })`. Given any of them, the advertised multiaddr's `/p2p/<PeerId>` is stable across restarts. Given none, a fresh ephemeral key is generated (fine for tests and throwaway dials).

### Connection gating

Gating stays **local and optional**, per invariant 3 (trust is local). The intended shape is an allowlist of `PeerId`s (and/or `NodeId`s resolved through the mapping above) checked at connection-gating time. This ADR fixes the identity binding that makes such a list meaningful; the check itself is deferred until a caller needs it — an allowlist enforced only at the connection layer is not a security boundary anyway, because envelope signature + admission remain the authority.

## Consequences

- A node's libp2p `PeerId` is as durable as its data directory, so static peer configs survive restarts.
- Compromise of `identity.json` compromises both the signing identity and the transport identity. This was already true in effect (the same file gates all node authority) and is the reason the file is written `0600`.
- Key rotation changes `NodeId` and `PeerId` together, which is the honest behaviour: it is a new node.
- Nothing in core depends on libp2p. `@mesh/identity` exposes seed bytes only; `@libp2p/crypto` stays inside the adapter (invariant 6).

## Rejected alternatives

- **Separate transport key persisted next to `identity.json`.** Two files, two rotation stories, and no verifiable link between `PeerId` and `NodeId`.
- **Deriving the libp2p key via a KDF from the seed** (e.g. HKDF with a "libp2p" label). Cleaner key hygiene in theory, but it breaks the property we actually want — that the peer serving a stream and the node signing it are provably the same public key — and adds a derivation another language must reimplement (invariant 10).
- **Using the `PeerId` as the `NodeId`.** Would make the domain layer depend on a libp2p encoding and would leave HTTP-only nodes without an identity.

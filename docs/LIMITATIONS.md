# Limitations

This is a proof of concept. Known security limitations are in [`../SECURITY.md`](../SECURITY.md); the reasoning behind individual decisions is in [`adr/`](adr/).

## What this is not (yet)

- Distributed tensor or pipeline parallelism
- Blockchain, native token, or global consensus
- Trustless confidential inference on arbitrary hardware
- Universal reputation score or global billing
- Production-grade KV-cache migration
- Required Nostr, libp2p or hosted registry
- Production graphical dashboard (the read-only `mesh-inspector` and the opt-in `devtools/mesh-lab` exist; neither is a required central UI)

## Not proven

- **NAT traversal on real hardware.** AutoNAT and DCUtR are wired up and tested on loopback only. There is a [manual two-host runbook](PROVE-NAT.md).
- **The public internet and scale.** Tests run on loopback or one host's Docker networks ([ADR 0010](adr/0010-multihost-proof.md)). The DHT has not been tested with many nodes or an adversary.
- **A many-address attack** against the connection caps ([ADR 0025](adr/0025-connection-limits.md)).
- **Real Nostr relays.** The hostile-relay gate runs the adapter against a hostile in-memory relay ([ADR 0022](adr/0022-discovered-peer-budget.md)). It has never faced a real relay's rate limits, NIP-42 auth, or partial propagation between relays.
- **Hardware-rooted attestation** does not exist; evidence is a software self-report.
- **A resume is not a fresh signature.** The signed envelope is a bearer credential for its cached output until it expires, at most ten minutes. Anyone who holds a copy, for example one captured on a plain-HTTP link, can pull that output again at the per-sender rate limit ([ADR 0027](adr/0027-resume-is-rate-limited.md)). Requiring a new signature per resume would break failover, because a failover node refuses the original message id as consumed. Use TLS, and treat an envelope as a secret while it is live.
- **Failover across mixed versions.** Both nodes must run a release that knows `ownerNodeId` (1.9.1 or later). A node that predates it answers `SCHEMA_INVALID` to a checkpoint that carries it, so a session cannot fail over from an upgraded node to an older one. Upgrade every node that may receive a checkpoint before upgraded nodes issue them ([ADR 0028](adr/0028-sessions-have-an-owner.md)).
- **Live envelopes per session are capped at 64.** A checkpoint carries at most 64 replay ids, so a session with 64 unexpired envelopes refuses the next one until the oldest expires. This keeps failover from re-executing an acknowledged envelope. Gateways treat a cached checkpoint whose policy digest differs from the current turn's as owned-peer-only, which also holds after a restart; a session that changes its signed policy between turns therefore stops failing over to public peers.
- **Discovery filters hosts by literal address only.** A discovered peer URL whose host is link-local (169.254.0.0/16, fe80::/10) or unspecified is refused ([ADR 0022](adr/0022-discovered-peer-budget.md)), but a DNS name that resolves to such an address is not resolved or checked at discovery time. Treat discovered peers as hostile and keep them to the `public` trust profile.
- **Many identities can fill the session and replay stores.** The session store keeps at most 10,000 sessions (least recently updated dropped first) and replay memory is swept of expired ids on every claim, but live ids and new sessions are otherwise bounded only by the per-sender rate limits. An attacker with many identities can still fill them, so a node that serves strangers should set `trustedGrantRoots`.

## Refused by design

These are refusals with reasons, not omissions.

- **A required central service.** Static peers and direct links must always work. Relays and registries may exist; none may be mandatory.
- **Hardware-rooted attestation.** Interfaces exist, backends do not ([ADR 0004](adr/0004-pluggable-attestation.md)).
- **A shared ledger of connections or peer behaviour** ([ADR 0016](adr/0016-no-connection-ledger.md)).
- **A shared replay store.** Replay memory stays per node; an envelope can be replayed once per node inside its expiry window, which is documented rather than solved ([ADR 0018](adr/0018-replay-memory-is-per-node.md)).
- **Tor as a transport** — deferred, and it would buy anonymity rather than confidentiality ([ADR 0015](adr/0015-tor-as-a-transport-adapter.md)).
- **An admin console.** A password-protected control plane that changes limits and starts processes is more surface than a local-first mesh needs.
- **Marketplaces, tokens, and global reputation.** Out of scope for this project.

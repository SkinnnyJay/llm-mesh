# Security policy

LLM Mesh routes prompts and model output between machines under local policy.
Its threat model assumes **hostile peers**, so a bug that lets an unadmitted
peer influence placement, read a prompt, or replay a turn is a security bug and
not a defect report.

## Reporting a vulnerability

Report privately through GitHub's **Report a vulnerability** button under this
repository's Security tab. That opens a private advisory only maintainers can
read. Please do not open a public issue for anything in the classes below.

Include what you have: the invariant you believe is broken, a reproduction or
failing test, and the commit you tested. A reproduction against
`scripts/demo-local-mesh.sh` or a `tests/e2e/*-gate.test.ts` case is the most
useful form.

We aim to acknowledge within a week. This is a pre-1.0 research project run by
volunteers; there is no paid bounty.

## Scope

This project is a **proof of concept**, and the README's status section is
deliberately explicit about what is unproven. Findings in unproven areas are
still welcome, but see "Known limitations" below before filing.

In scope — these map to the invariants in [`AGENTS.md`](AGENTS.md):

- Prompt or model output reaching a peer that local policy did not admit
  (invariants 4, 5).
- Private-sensitivity work reaching a peer whose trust profile is `public`,
  including via failover (invariants 4, 8).
- Accepting an envelope or checkpoint whose signature does not verify, or
  replaying an acknowledged one (invariants 2, 7).
- A checkpoint accepted from an issuer local policy did not allow.
- Prompts, model output, secrets, or raw checkpoints written to logs or traces
  by default (invariant 9).
- Remote-triggered resource exhaustion that survives the admission bounds.
- A peer influencing another node's placement decisions beyond advice
  (invariant 3).

Out of scope:

- Anything reachable only with `--insecure-dev`. That flag exists to make the
  identity ladder visible during development and is documented as unsafe.
- An operator configuring a public peer and then sending it private work with
  `sensitivity` unset. Sensitivity is the operator's declaration; the mesh
  enforces it, it does not infer it.
- Attacks that require an already-compromised local machine, since the node's
  identity key and SQLite database live there.
- Relay or Nostr relay operators seeing metadata they are structurally able to
  see. Discovery is public by design; content is not routed through it.
- Denial of service against a relay you do not run.

## Known limitations

These are documented, not hidden, and are not treated as vulnerabilities:

- **Transport encryption does not hide prompts from the executor.** Privacy is
  a placement constraint, not a transport property (invariant 4).
- **A signed claim is not enforced behaviour.** Attestation says what a node
  reports about itself; it does not prove what the node does (invariant 2).
- **Open discovery can still be flooded.** A Nostr relay or anyone on the LAN
  can announce up to 64 public peers per discovery source before honest ones
  arrive, and can point those at loopback or private addresses on the
  gateway's own network. Requests to them are limited to mesh routes on a bare
  origin, and they never receive private work. `--nostr-announcer` closes this
  for Nostr. See [ADR 0022](docs/adr/0022-discovered-peer-budget.md).
- **P2P is not production-hardened.** The DHT is gated on loopback, relay
  discovery is tested against an in-memory relay, and the NAT services are
  exercised where there is no NAT. See the README's "Production P2P" section.
- **No hardware-rooted attestation.** Reserved deliberately; see ADR 0004.
- **Resume serves cached output only to the sender that produced it.** A
  `requestId` is chosen by the sender, so the cache is keyed on both; before
  that fix a caller naming someone else's request id was handed their tokens.
- **An envelope can be replayed across nodes.** Replay memory is per node, so
  the same signed envelope can be executed once on each node in a mesh while it
  is still fresh. Every node is behaving correctly; the bound is the envelope's
  expiry window, at most ten minutes, not a shared record. See
  [ADR 0018](docs/adr/0018-replay-memory-is-per-node.md) and
  [ADR 0024](docs/adr/0024-replay-claims-and-envelope-lifetime.md).
- **Connection caps count addresses, not people.** One address, or one IPv6
  /64, may hold 64 sockets, and the HTTP listener 1,024 in total; libp2p
  keeps its own cap of 300. Name a reverse proxy with `--trusted-proxy`, or
  every client behind it shares its 64. Anyone who can connect from an exempt
  address is limited only by the total cap and the per-sender limits, so do
  not exempt loopback on a node reached through a same-host tunnel. An
  attack from many addresses can still fill the total cap and refuse honest
  clients while it lasts. See [ADR 0025](docs/adr/0025-connection-limits.md).
- **The admin console password is one shared secret.** Anyone holding
  `MESH_ADMIN_PASSWORD` can change a node's limits and start or stop its
  agents. There are no per-user accounts or roles. The console binds loopback
  by default and refuses a non-loopback bind without TLS ([ADR 0027](docs/adr/0027-admin-console.md)).
- **Authorization is off by default.** With no `--grant-root`, a node executes
  for any sender whose envelope verifies. Capability grants (ADR 0014) are what
  turn that into "only principals a fleet root vouched for", and an operator has
  to switch them on. `mesh-node doctor` reports which of the two a node is in.
- **Grant revocation is expiry, not a feed.** A stolen principal key stays usable
  until its grant expires (7 days by default) or an operator sets
  `--deny-sender`, which is the immediate cutoff. Compromise of the fleet root
  key is total until every node's trusted roots are edited. Both are accepted
  costs of having no central service to revoke through (invariant 1).

## Supported versions

Only the latest release on `main` is supported. There are no backported fixes.

# ADR 0010 — Proving M7 across a boundary, and what a boundary made of Docker is worth

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design + M7 multi-host proof slice  

## Context

M7 shipped three ways to reach a peer you were not configured with: circuit relay (ADR 0007), Kademlia peer routing (ADR 0008), and Nostr announcements (ADR 0009). Every one of them is gated on loopback, and the README says so in the "Still open" table — three separate rows amounting to "none of this has crossed a network boundary."

Loopback gates are not worthless: they prove the wiring, the signatures, and the admission behaviour. But they cannot fail in the way the feature is supposed to prevent. On loopback the direct address always works, so a test that appears to prove "the gateway reached the worker through the relay" proves only "the gateway reached the worker." The interesting claim — that work still flows when the direct path is *impossible* — was never exercised. That is the difference between wiring and routing.

The obvious way to fix this is to rent two hosts behind different NATs. That buys the real answer and costs money, credentials, an internet dependency in the test path, and a proof nobody can reproduce on a laptop. The question this ADR answers is what to do instead, and how much less it proves.

## Decision

Prove the paths against **Docker Compose networks that cannot route to each other**, behind an opt-in gate (`MESH_MULTIHOST_LIVE=1` plus a reachable daemon). Docker's bridge isolation rules drop traffic between networks, so "the gateway cannot dial the worker" is enforced by the kernel rather than by the test's good manners.

```text
mesh-a 172.31.10.0/24            mesh-b 172.31.11.0/24
  worker .10                       gateway .10
        \                                /
         relay .2 ── one container ── relay .2
   nostr-relay .3 ── one container ── nostr-relay .3
```

`worker` and `gateway` share no network. Only the two relays are dual-homed, and both are reached by *name*, which resolves to a different address on each side.

Four scenarios, orchestrated by `scripts/prove-m7-multihost.sh`, asserted by `tests/e2e/m7-multihost-gate.test.ts` against the JSON report the script emits:

0. **The split is real.** The gateway container opens a TCP connection to the worker's own address and it times out. Every claim below is void without this one, so it runs first and aborts the script if the networks turn out to be reachable.
1. **Relay.** The gateway is given only `/dns4/relay/…/p2p-circuit/p2p/<worker>`, chats, and the worker's own checkpoint shows it owns the session. The gateway may cache that worker-signed checkpoint for resume; it must not re-issue.
2. **DHT.** The gateway is given a peer id and one bootstrap peer — no worker address — resolves it, and work lands on the worker.
3. **Nostr.** The gateway starts with no peers at all, reads the in-compose relay, finds the worker, executes there, and still refuses that peer private work.
4. **Negative.** The same DHT configuration with no bootstrap peer reaches nobody, and no session appears on the worker.

The always-on half of the gate file runs the in-compose Nostr relay (`scripts/nostr-relay-mock.mjs`) against the real adapter over a real websocket, so the harness the Docker proof depends on is itself covered when Docker is absent. Every other Nostr test swaps the socket for an in-memory pool.

### What the proof forced into the product

Building a topology where the direct path is genuinely impossible immediately broke three things that loopback had been hiding. These are the substance of this slice; the compose file is scaffolding around them.

- **`--relay` never made a node reachable.** It added the circuit transport, which is the ability to *dial* a relayed address. Being reachable through a relay requires a reservation, and a reservation requires listening on `<relay>/p2p-circuit`. New `--relay-peer <multiaddr>` (repeatable, requires `--relay`) adds that listen address, so the node keeps its direct address and gains a relayed one. Without it, "M7 supports circuit relay" meant a mesh in which every node could dial through a relay and none could be found through one.
- **Mesh streams did not survive a relay.** A relayed connection is *limited* — the relay caps bytes and duration — and libp2p refuses to run a protocol over a limited connection unless the protocol opts in at both ends. The dial succeeded and the stream died, surfacing as `EXECUTOR_UNAVAILABLE` with no hint of a cause. The four mesh protocols now opt in.
- **A node behind a relay announced an address nobody could reach.** `--nostr` published whatever the node bound. A node that reserved a relay slot did so precisely because its bound address is not somewhere a stranger can dial, so it now announces the relayed address when it holds one.
- **One relay, two addresses.** A dual-homed relay advertises both, and the reservation the worker gets is only usable from one side. New `--libp2p-port <port>` and `--announce <multiaddr>` let the relay advertise a single name (`/dns4/relay/tcp/4001`) that resolves correctly from either network — which is also what a real relay with a DNS name looks like, and what a node behind a port mapping needs.
- **DHT find answered with loopback.** `findPeer` returned the first advertised address, which for a node that binds `0.0.0.0` is usually `127.0.0.1`. That address is undialable from another host, and `--peer /p2p/<id>` dialed the peerstore's copy of it without resolving. Address picking now prefers routable direct, then circuit, then loopback; peer-id-only dials and checkpoint `request()`s resolve through the DHT first; and a node behind a relay should `--announce` its circuit address so the record strangers receive is one they can use.

## Consequences

- **Proven:** work crosses a boundary the kernel enforces, over each of the three discovery paths, and lands on the node that owns the session. Discovery still never promotes a peer to `owned`: the relay-discovered worker executes normal work and is refused private work in the same run. The negative case is proven in the same topology as the positives, so it is a property of the routing and not of a differently-configured test.
- **Not proven, and not implied:**
  - **Home-router NAT.** Docker bridge isolation is a routing table, not a NAT device. There is no port-restricted cone, no symmetric NAT, no UPnP, no carrier-grade NAT, no consumer router dropping inbound SYNs. AutoNAT's verdict and DCUtR hole punching remain untested against anything that behaves like a real middlebox (ADR 0007 stands unchanged).
  - **The public internet.** No latency, no packet loss, no MTU surprises, no asymmetric routes, no ISP.
  - **DHT at scale or under adversaries.** Three nodes is not a network; Sybil, eclipse, and record poisoning need many nodes and a hostile one (ADR 0008 stands unchanged).
  - **Real Nostr relays.** The in-compose relay accepts everything a well-formed signature carries. It has no rate limits, no kind allowlist, no write auth, no moderation, and no partial propagation — which is most of what makes real relays hard (ADR 0009 stands unchanged; `MESH_NOSTR_LIVE=1` remains the only path that touches real ones).
- **A relayed stream is capped.** The default circuit-relay limits are 128 KiB and two minutes per connection. A long generation over a relay will be reset mid-stream, and the client sees a failed turn rather than a truncated answer. Relaying is a way to be reachable, not a way to move bulk; a relay operator who wants otherwise raises their own limits.
- **The compose topology is not a deployment template.** `--insecure` and `--allow-open-rehydrate` are set because it is a sealed test network with no strangers in it. Both are refusals-by-default elsewhere for good reason.
- **The gate skips rather than fails without Docker,** and `scripts/prove-m7-multihost.sh` names a dead daemon as the cause instead of emitting compose errors. `npm test` stays green on a machine that has never installed Docker, which is the normal case for this repo.
- The three README rows about multi-host gaps narrow rather than disappear: the "no multi-host run" clause is now false, everything about NAT and hostility is still true.

## Rejected alternatives

- **Two rented cloud hosts behind real NATs.** The proof everyone actually wants, and the only one that settles the NAT question. Rejected for now because it puts credentials, spend, and an internet dependency in the test path, and produces a result no contributor can reproduce. It is the right next step for the NAT claim specifically, and this ADR does not pretend to have replaced it.
- **Linux network namespaces driven by a shell script.** Cheaper than Docker and closer to the metal, and it would run on exactly one of the platforms this project is developed on. Docker Desktop is already how a macOS contributor gets Linux networking.
- **One shared network, with the direct path blocked by iptables rules inside the containers.** Fewer moving parts, and the isolation becomes something the test asserts about itself. A rule that silently fails to apply turns every scenario into a false positive; separate networks make the isolation structural, and scenario 0 checks it anyway.
- **A public Nostr relay and a public bootstrap peer instead of in-compose ones.** More realistic, and it makes the proof depend on third-party infrastructure that can rate-limit, moderate, or vanish — plus it would put a default relay set into a test that is supposed to demonstrate the mesh needs none (invariant 1).
- **Pulling an off-the-shelf Nostr relay image.** Avoids writing a websocket server, and adds an unpinned third-party image to the supply chain for a test double. The mock enforces the two relay behaviours the adapter depends on — signature checking and addressable replacement — in about 200 lines with no new dependency, and it mirrors `adapters/discovery-nostr/tests/fake-relay-pool.ts`, which stands in for the same relay without a socket.
- **Asserting the scenarios in bash only.** The script already checks everything it reports. Emitting a JSON report and asserting on it from Vitest keeps the orchestration in one place while making the claims fail as tests, next to the loopback gates they extend.

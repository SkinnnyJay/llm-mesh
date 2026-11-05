# ADR 0025 — Cap the sockets one address, and the whole node, may hold

**Status:** Accepted
**Date:** 2026-11-04
**Deciders:** follows [ADR 0024](0024-replay-claims-and-envelope-lifetime.md), whose eval found the slow-client problem this finishes

## Context

1.4.0 gave a client ten seconds to send its whole request. That bounds how
long one stalled socket lives. It does not bound how many there are: inside
those ten seconds one address could open sockets until the process ran out of
file descriptors, and every honest client would then be refused by the
operating system rather than by the node.

The design spec has always put "connection limits" first in the admission
order. Nothing implemented it.

## Decision

1. **The HTTP transport counts open sockets per client and in total**, on
   accept rather than per request, because a socket costs a file descriptor
   whether or not it ever sends a request. A socket over the per-client cap
   is answered `503` with `Retry-After: 1` and destroyed in the same tick, so
   the HTTP parser never gets to read a request from it, and the client sees
   a refusal it can back off from rather than a bare reset. Node itself drops
   a socket over the total cap (`server.maxConnections`), without an answer.

2. **One client is one IPv4 address, or one global IPv6 /64.** IPv4 carried
   in IPv6 (mapped, in dotted or hex form, and NAT64) counts as its IPv4
   address. A single host is routinely given a whole global /64, so a
   per-address cap there would be dodged by rotating through it. Link-local
   and unique-local IPv6 addresses count individually, because every peer on
   a LAN shares the link-local /64.

3. **Defaults: 64 per client, 1,024 in total.** A gateway drives at most 32
   concurrent executions at a worker (the transport's execution cap), so 64
   leaves it headroom. `0` disables either cap, as it does for the per-sender
   limits. Both are `--max-connections-per-address` and `--max-connections`,
   with matching environment variables and YAML keys.

4. **Named proxies are exempt from the per-client cap** (added in 1.6.0).
   `--trusted-proxy <address|cidr>` names them, because a proxy's pooled
   sockets carry many clients' requests and say nothing about any one of
   them. The total cap still counts every socket, and per-agent limits behind
   a proxy come from the per-sender caps, which key on the signed sender
   rather than an address a NAT or proxy rewrites.

   **Loopback is not exempt by default.** That was tried and reverted before
   release: a same-host tunnel (cloudflared, ngrok, `tailscale serve`, a local
   nginx) makes every internet client look like 127.0.0.1, so exempting
   loopback unasked lifted the cap for all of them. Several agents on one host
   share 64 sockets, which holds dozens of agents; an operator who knows
   loopback is only local can name it with `--trusted-proxy 127.0.0.1`.

5. **libp2p keeps its own cap.** libp2p's connection manager holds at most
   300 connections by default and rate-limits inbound connections per host.
   `--max-connections` does not change it: passing it through would raise
   libp2p from 300 to 1,024, and libp2p over its cap prunes existing peers
   rather than refusing the newcomer.

## Consequences

**A remote reverse proxy has to be named with `--trusted-proxy`**, or every
client behind it shares the proxy's 64 sockets. The node never reads
`X-Forwarded-For` for this: the cap is counted when a socket is accepted,
before any header arrives, and a proxy's pooled sockets do not belong to any
one client anyway.

The cap does not stop a distributed attack from many addresses. The total
cap keeps such an attack from exhausting the node's file descriptors, at the
price of refusing honest clients while it lasts. That is the same trade every
server without an upstream filter makes.

Node raises its soft file-descriptor limit to the hard limit at startup, so
the total cap normally fires well before the process runs out. On a host
whose hard limit is near 1,024, lower `--max-connections`, because SQLite,
outbound peer sockets and executors share the same descriptors.
`mesh-node doctor` warns when this host's limit is below the cap, plus 300
for libp2p when it runs, plus 256 headroom.

Cloud providers that hand out single IPv6 addresses from one shared /64 put
those hosts in one bucket. They are normally one operator's machines.


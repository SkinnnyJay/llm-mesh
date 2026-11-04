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

## Consequences

**Behind a reverse proxy, every client shares the proxy's address**, so the
per-address cap applies to all of them together. An operator who puts a proxy
in front of a node should either raise the cap or set it to `0` and let the
proxy limit per client. The node does not read `X-Forwarded-For`; trusting a
header any client can set would make the cap optional for attackers.

The cap does not stop a distributed attack from many addresses. The total
cap keeps such an attack from exhausting the node's file descriptors, at the
price of refusing honest clients while it lasts. That is the same trade every
server without an upstream filter makes.

Node raises its soft file-descriptor limit to the hard limit at startup, so
the total cap normally fires well before the process runs out. On a host
whose hard limit is near 1,024, lower `--max-connections`, because SQLite,
outbound peer sockets and executors share the same descriptors.

Cloud providers that hand out single IPv6 addresses from one shared /64 put
those hosts in one bucket. They are normally one operator's machines.

The libp2p transport is not covered. It has its own connection manager, and
its limits are its own configuration.

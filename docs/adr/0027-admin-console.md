# ADR 0027 — The admin console: per-node API, separate password, in-process agents

**Status:** Withdrawn in 1.9.0. Built in 1.7.0 and 1.8.0, then removed.
**Date:** 2026-11-04
**Deciders:** phases A1–A6 of the [admin console design](../specs/2026-11-04-admin-console-design.md)

## Withdrawn

The console, its API, the per-node metrics store, the agent supervisor and
the live-limit hooks were removed in 1.9.0, at the owner's decision. A
password-protected control plane that can change limits and start processes
is more surface than a local-first mesh needs, and nobody's workflow depended
on it. What it was built on stays: executors report the usage their models
track ([ADR 0026](0026-executors-report-usage.md)), and the node's
content-free logs and OpenTelemetry spans remain the way to observe it.

The rest of this record is kept as written, so a future proposal can see what
was tried and why it went.

## Context

The design asked for one page that shows, live and over time, each agent's
requests, token usage, model, cost, latency, thinking, memory, errors and
refusals, and that lets an operator change limits, define metrics and alerts,
and create agents. It had to do that without a central collector
(invariant 1), without storing content (invariant 9), and without letting a
peer's claims pass as this node's facts (invariant 2).

## Decision

1. **Each node keeps its own metrics.** `@mesh/metrics` builds one
   content-free `InteractionRecord` per request (sender, model, token counts,
   phase timestamps, placement candidates and attempts, refusal code), folds it
   into per-minute rollups, and stores them in the node's SQLite file. After
   `MESH_ADMIN_RETENTION_DAYS` (7) the minutes are folded into gzip chunks of
   `MESH_ADMIN_CHUNK_DAYS` (7) days at hourly resolution, and
   `MESH_ADMIN_ARCHIVE_CHUNKS` (52) of those are kept. A property test holds
   every record free of prompt text.

2. **The admin API is a separate listener with a separate secret.**
   `@mesh/admin-http` serves `/admin/v1` on `MESH_ADMIN_PORT` (8790), off
   unless `MESH_ADMIN_PASSWORD` (12+ characters) is set. The password comes
   from the environment only: never `mesh-node.yaml`, never a flag that shows
   in `ps`. It is hashed with scrypt at startup and compared in constant time.
   - A browser logs in for an `HttpOnly`, `SameSite=Strict` cookie that lasts
     12 hours. Scrapers and other nodes send the password as a bearer token.
   - Five failures from one address in a minute lock that address out for the
     rest of the minute.
   - A change must be JSON from the same origin, so a cross-site form cannot
     make one. Every change is written to an audit log with its before and
     after values.
   - Beyond loopback the console refuses to start without the node's TLS
     certificate.

3. **Only live settings are editable.** Per-sender concurrency and rate
   limits, the deny list, and the connection caps apply to the next request
   without a restart and persist across one. A setting that only takes effect
   at startup is refused with the flag that changes it, instead of being
   accepted and silently ignored.

4. **Agents the console creates are in-process nodes.** Each is a `startNode`
   with its own identity, data directory (`<dataDir>/agents/<id>`) and
   loopback port, so a desktop app or `mesh-client` talks to it like any
   node. Specs persist in `<dataDir>/agents.json` and autostart on boot. The
   `cli-agent` executor runs tools, so creating one needs
   `MESH_ADMIN_ALLOW_CLI_AGENT=1`.

5. **Other nodes are proxied, server to server.** `MESH_ADMIN_TARGETS` names
   other nodes' consoles. This server asks them with their passwords, which
   never reach the browser. A target that does not answer shows as an agent
   in `error`; the page still loads.

6. **Usage a peer reports is labelled as the peer's.** A forwarded request's
   record says `usageSource: "peer"`, and the console says the figures are the
   peer's claim. Cost the model reported and cost estimated from the price
   table are kept in separate fields and never summed into one figure without
   saying so.

7. **A forwarded request counts once, where it ran.** It is in two nodes'
   rollups: the gateway's, which routed it, and the peer's, which ran it.
   Rollups carry the serving peer, so a view that adds agents together
   (overview totals, top token usage, custom metrics, alerts) leaves out a
   gateway's forwarded requests whose peer the console also watches, and
   shows them as "forwarded" on the gateway's row instead. A request
   forwarded to a peer nobody watches stays in the gateway's figures, labelled
   as that peer's claim. Peers are matched by address, so a peer reached over
   libp2p, or by a name the console does not watch it under, is not matched
   and can still count twice.

8. **The console is a static React build served by the admin listener.** It
   holds its state in a module store read through `useSyncExternalStore`, and
   loads data from event handlers, a poller and the server-sent event stream
   (ADR 0023). Charts are plain SVG using a validated categorical palette.

## Deviations from the design

- **Admin settings are environment variables only.** The design made the
  admin port and retention flags and YAML keys too. The password must not
  be either, and keeping every admin setting in one place was simpler to
  review than splitting them. `MESH_ADMIN_PORT` replaces `--admin-port`.
- **Prometheus text is at `/admin/v1/prometheus`**, behind the same password,
  not an open `/metrics`.
- **Not built:**
  - per-session transcript length and checkpoint size, and session-cache
    evictions, which node-core does not count yet;
  - discovery sources and when each peer was last seen;
  - the log level as a live setting;
  - saved dashboard layouts. Custom metrics (a measure, a filter, a split)
    cover the saved filter half of a "view".

- **No chart library.** The design allowed one with an ADR. Four line charts
  and a bar list did not justify a dependency, so they are hand-drawn SVG.
- **No code is extracted from mesh-lab.** The supervisor calls `startNode`
  directly, which is all mesh-lab's supervisor does for a node.
- **Trace links** need `MESH_ADMIN_TRACE_URL`, a template with
  `{requestId}`; the console does not discover a tracing backend.

## Consequences

The fake executor now reports token usage, so its event stream has one more
event. Tests that pinned the exact sequence were updated.

The metrics tables share the node's SQLite file, so a node with the console off
still writes rollups. That costs one small write per request and is what lets
a console turned on later show history.

The console can stop a node's agents and change its limits. Anyone who has
the password has that power, which is why it is a different secret from
`MESH_CHECKPOINT_TOKEN` and why the console stays on loopback by default.

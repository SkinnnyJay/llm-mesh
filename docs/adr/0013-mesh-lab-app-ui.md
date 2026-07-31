# ADR 0013 — Mesh Lab (devtools) App-UI stack

**Status:** Accepted  
**Date:** 2026-07-29  
**Deciders:** project design (App-UI / local debug only)

---

## Context

Operators need an interactive view of a local mesh (ring of clients/nodes/inference,
live handshakes and forwards, spawn/stop, send chat) that the production-safe
read-only `mesh-inspector` does not provide. Adding React/ShadCN into
`apps/mesh-inspector` or into `mesh-node` would pull UI deps into the default
build and risk a remote admin surface on every node.

---

## Decision

1. Ship **Mesh Lab** under `devtools/mesh-lab/` as a private workspace package.
2. Allow App-UI dependencies **only** in that package:
   - React 19, Vite, Tailwind CSS v4
   - shadcn/ui (copied components + Radix primitives)
   - `@xyflow/react` for the interactive ring
   - Zustand for ephemeral UI state (selected actor, packet overlays)
   - Fastify for the local supervisor API (already adopted for mesh HTTP)
3. Gate runtime with `MESH_LAB=1`; default bind `127.0.0.1`; refuse non-loopback
   without `MESH_LAB_ALLOW_REMOTE=1`.
4. Keep lab **out of** default `build:topo` / `verify`. Opt-in via `npm run lab`
   / `npm run lab:build`, or `MESH_LAB_BUILD=1 npm run build` (see `scripts/build.sh`).
5. Do **not** add admin/debug routes to production `mesh-node` HTTP for v1;
   the supervisor wraps `startNode` / `chat` and emits `LabEvent`s itself.
6. Production `mesh-inspector` remains content-free (invariant 9). Lab may show
   message previews under the explicit env gate.

---

## Consequences

- Removing or ignoring `devtools/` leaves the mesh POC unchanged.
- Core packages must not import React, Zustand, or xyflow.
- Lab is insecure-by-design for local debugging; docs must keep the banner visible.

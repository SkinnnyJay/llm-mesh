# ADR 0012 — OpenTelemetry tracing: MeshTracer port, three spans, app-edge OTLP

**Status:** Accepted  
**Date:** 2026-07-28  
**Deciders:** project design (Phase C1 product override; deferred spec 2026-07-27 unblocked)

---

## Context

`docs/superpowers/specs/2026-07-27-opentelemetry-deferred-spec.md` was filed as deferred pending:

1. Dual reviews scoring ≥ 9/10 — **met** (CEO 9/10, Eng 9/10 on 2026-07-27).
2. Day-one "prompt never in spans" tests — **met in this ADR's implementation**.
3. Sustained multi-hop debugging need — **product override**: M7 multihost proof now produces multi-hop `requestId` paths across HTTP ↔ libp2p ↔ relay that grep alone handles poorly.

Non-negotiable invariants in scope:

- Invariant 2: Claims ≠ facts — spans carry only structural metadata, never model outputs.
- Invariant 9: Observability is content-free by default — span attributes are an allowlist; prompts, outputs, secrets, and payloads are explicitly excluded.
- Invariant 6: Adapters stay out of core — SDK registration is app-edge only.

---

## Decision

### 1. New package: `@mesh/observability`

A thin port that lives in `packages/observability`. It does **not** ship an SDK; it exports:

- `MeshTracer` interface — one method: `startSpan(name, attrs?): MeshSpan`
- `MeshSpan` interface — `end()` and `setError(code)` only
- `SafeSpanAttributes` — the allowlist: `{ requestId?, sessionId?, peer? }`
- `noopTracer()` — pure noop, zero allocation, no OTel dependency at runtime
- `getMeshTracer(name)` — wraps the `@opentelemetry/api` global registry

The OTel API package (`@opentelemetry/api@1.9.1`) is added as a runtime dependency.
Its global registry is a noop until an SDK is registered, making `getMeshTracer()`
safe to call in any environment.

`@opentelemetry/sdk-*` packages are **forbidden** from `packages/observability` and
all packages under `packages/`. SDK installation is an app-edge concern only.

### 2. Three spans

| Span name | Boundary | Attributes |
|---|---|---|
| `mesh.client.request` | `mesh-client/chat.ts` — wraps the full dial+execute | `mesh.request_id`, `mesh.session_id` |
| `mesh.request.admit` | `node-core/in-process-node.ts` — after `admitEnvelope` returns ok | `mesh.request_id`, `mesh.session_id` |
| `mesh.peer.forward` | `node-core/in-process-node.ts` — at each `peer.forward` log point | `mesh.request_id`, `mesh.peer` |

Spans are purely structural. No prompt text, model output, policy content, or
session transcript may appear in any span name or attribute.

### 3. App-edge OTLP

When `MESH_OTEL_ENDPOINT` is set in the environment, `mesh-node` and `mesh-client`
register an OTLP HTTP exporter via `@opentelemetry/sdk-trace-node` and
`@opentelemetry/exporter-trace-otlp-http`. If the endpoint is absent or the export
fails, the global registry remains noop — mesh operation is never interrupted.

Apps add:
- `@opentelemetry/sdk-trace-node@2.10.0`
- `@opentelemetry/exporter-trace-otlp-http@0.221.0`

These packages are forbidden in any `packages/` workspace.

### 4. Day-one tests (normative)

`packages/observability/tests/tracer.test.ts` must verify:

1. `noopTracer()` never throws, even under repeated calls.
2. An OTel-backed tracer creates spans whose serialized form does **not** contain a
   distinctive prompt substring — proving the attribute allowlist is not accidentally
   bypassed.
3. `span.end()` catching exporter errors does not propagate them.
4. `getMeshTracer()` returns a noop tracer when no SDK is registered (default state).

The logging gate (`packages/logging/tests/logger.test.ts`) must remain green.

---

## Rejected alternatives

| Alternative | Reason |
|---|---|
| `MeshTracer` port with no OTel dep at all (pure TS) | Requires every app to re-implement the OTel wrapping; global registry is the designed mechanism |
| `@opentelemetry/api` in apps only, not in `packages/observability` | Makes `getMeshTracer` unavailable to `node-core` without injecting a tracer factory |
| Auto-instrumenting HTTP bodies | Violates invariant 9; GenAI conventions attach prompt text |
| Required collector / non-optional OTLP | Violates invariant 1 (no required central service) |
| Replacing Pino with OTel logs | Pino is the primary observability path; spans are supplemental |

---

## Consequences

- `packages/observability` added to workspace and build topology.
- `packages/node-core` gains a dep on `@mesh/observability`.
- `apps/mesh-client` gains `@mesh/observability` + optional OTLP SDK packages.
- `apps/mesh-node` gains optional OTLP SDK packages.
- Quick adopt matrix in `LIBRARIES.md §16` updated from "defer" to "adopt (`@opentelemetry/api`); SDK planned (app-edge)."
- Deferred spec header updated to reflect product override + shipped status.

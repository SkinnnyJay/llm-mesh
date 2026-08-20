# Optional-feature backlog

Everything here is **optional**: nothing on this list blocks a milestone on the table in `CLAUDE.md`, and nothing on it is scheduled. The list exists so that a good idea has somewhere to go that is not the codebase.

**Nothing here gets built without passing the gate below.** An item's presence on the list is not approval; it is a record that someone thought about it.

## The gate

Each item runs the same pipeline, in order. A stage cannot be skipped, and a stage's output is a file in the repo, not a chat message.

| # | Stage | Output | Done when |
|---|---|---|---|
| 1 | **Research** | `docs/research/<date>-<slug>.md` | Alternatives, library versions and their security properties, and the open spikes are written down. Unverified claims are labelled unverified |
| 2 | **Design** | Design section in the research doc, or its own spec | The shape is decided and the rejected alternatives say *why* |
| 3 | **Spec** | `docs/specs/<date>-<slug>.md` | A second person (or agent) could build it without asking a question |
| 4 | **CEO-scope review** | Review findings appended to the spec | **≥ 9/10.** Does this serve the north star, or is it scope leak wearing a good idea's clothes? |
| 5 | **Eng-architecture review** | Review findings appended to the spec | **≥ 9/10.** Does it violate an invariant, put an adapter in core, add a required central service, or collapse claims into facts? |
| 6 | **ADR** | `docs/adr/00NN-<slug>.md` | Only if the item is foundational — a new port, a new trust surface, a new dependency outside the `docs/LIBRARIES.md` adopt matrix |
| 7 | **Plan** | `docs/plans/<date>-<slug>.md` | Tasks are vertical slices, each ending in a commit |
| 8 | **TDD** | Code | Tests define behaviour, protect an invariant, prove adapter interchangeability, or exercise a failure. Tests that mirror types or chase coverage do not count |

Both reviews are run **independently, with full repo access and no shared context**. Two 8/10s are not a 9/10; a 9/10 that required the reviewer to be told the answer is an 8/10. If a review lands below 9, the item goes back to research with the objection recorded — it does not get argued up.

The reviews exist to kill things. An item that has been through the gate and been rejected stays on this page with its rejection, so the next person does not rediscover it.

## Ordered candidates

Order is by *what would have to be true first*, not by appeal.

### 1. T2 — CLI-agent executor (Claude Code / Codex CLI / Cursor CLI via ACPX)

**Stage: implemented** (2026-07-28 product override). Normative record: ADR 0011 / `adapters/executor-cli-agent`.

Shipped gate is intentionally narrow: advertise `toolExecuting`, deny non-local senders unless `--allow-cli-agent-public`, refuse non-loopback bind without that flag. That is **not** a general `PolicyEngine`. Failover for tool side-effects remains unsupported.

- Research + original deferral reasoning: [`docs/research/2026-07-27-acpx-cli-agent-executor.md`](../research/2026-07-27-acpx-cli-agent-executor.md)
- Spec (historical deferral body + Implemented header): [`docs/specs/2026-07-27-t2-cli-agent-executor-deferred-spec.md`](../specs/2026-07-27-t2-cli-agent-executor-deferred-spec.md)
- Backlog: [`TODOS.md`](../../TODOS.md) T2
- Archived resume notes: [`t2-cli-agent-executor-review.md`](t2-cli-agent-executor-review.md)

### 2. Hardware attestation backends (TPM quote, SGX report)

**Stage: research + deferred-spec + dual review complete. APPROVE DEFER (CEO 9 / Eng 9).**

The `AttestationProvider` port and the `software` backend ship today ([ADR 0004](../adr/0004-pluggable-attestation.md)); the hardware kinds are reserved and unimplemented, deliberately. Emulated TPM is forbidden.

- Research: [`docs/research/2026-07-27-hardware-attestation.md`](../research/2026-07-27-hardware-attestation.md)
- Deferred spec: [`docs/specs/2026-07-27-hardware-attestation-deferred-spec.md`](../specs/2026-07-27-hardware-attestation-deferred-spec.md)

**Blocked on (hardware):** item 2a (P0) shipped; Linux TPM + offline EK-verify spikes positive; dual reviews ≥9/10 on a *hardware* build plan.

### 2a. Attestation challenge–response (software freshness) — carved from #2

**Stage: client verifier + opt-in chat preflight shipped** (2026-07-29). Protocol + software backend + `POST /v1/attestation` + `mesh-client attest` + `chat --require-attestation` (nonce → verify with `expectedChallenge` / `maxAgeMs` before prompt egress). **No admission hard-gate** — software claims stay advisory.

- Spec: [`docs/specs/2026-07-28-attestation-challenge-response-spec.md`](../specs/2026-07-28-attestation-challenge-response-spec.md)

**Still open:** wiring verify into placement/admission would need an explicit ADR; do not silently hard-gate execute on software evidence.
**Cost if wrong:** operators believe software challenge–response equals hardware trust.

### 3. YAML node/client config

**Stage: implemented** (CEO 9 + eng 9; plan + TDD).

Optional `mesh-node.yaml` / `mesh-client.yaml` / `--config`; apps-owned Zod `.strict()` loaders; presence-only env overlay. Gate: [`tests/e2e/yaml-config-gate.test.ts`](../../tests/e2e/yaml-config-gate.test.ts).

- Research + design: [`docs/research/2026-07-27-yaml-config.md`](../research/2026-07-27-yaml-config.md)
- Spec: [`docs/specs/2026-07-27-yaml-config-spec.md`](../specs/2026-07-27-yaml-config-spec.md)
- Plan: [`docs/plans/2026-07-27-yaml-config.md`](../plans/2026-07-27-yaml-config.md)

**Policy:** argv-sourced flags > present `MESH_*` env > YAML > defaults; unsafe doors **and** `checkpointToken` omitted from file schema; curated Zod `.strict()` allowlists; loader in apps not core.

### 4. OpenTelemetry

**Stage: implemented** (2026-07-28 product override). See ADR 0012 / `packages/observability`.

Logs are structured Pino with redaction (invariant 9). Defer until multi-hop ops pain is real; if built later: app-edge OTLP, allowlisted attrs, default off, never required.

- Research: [`docs/research/2026-07-27-opentelemetry.md`](../research/2026-07-27-opentelemetry.md)
- Deferred spec: [`docs/specs/2026-07-27-opentelemetry-deferred-spec.md`](../specs/2026-07-27-opentelemetry-deferred-spec.md)

**The review question is invariant 9.** Span attributes must never carry prompts/outputs/secrets; tests must fail if they do.

### 5. App UI / inspector

**Stage: implemented (minimal)** — `apps/mesh-inspector` read-only proxy over stats/profile/health/attestation. No Zustand in core.

**Mesh Lab (2026-07-29):** interactive ShadCN + React Flow ring under `devtools/mesh-lab`, ENV-gated (`MESH_LAB=1`), excluded from default `build:topo`. See [ADR 0013](../adr/0013-mesh-lab-app-ui.md).

## Adding to this list

Add the item with: what it is, why *now* rather than later, what would have to be true first, and what it would cost if it were wrong. An item with no "what would have to be true first" is not ready to be on the list.

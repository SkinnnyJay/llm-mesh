# T2 — CLI-agent executor: archived resume checklist

**Status: shipped (historical).** This checklist guided the pre-build deferral. The adapter shipped 2026-07-28 under product override — see ADR 0011 and `adapters/executor-cli-agent`.

**Do not treat this file as a build blocker.** Gaps that remain are recorded honestly below; they are follow-ups, not a reason to pretend the package does not exist.

## What shipped

| | Where |
|---|---|
| Adapter | `adapters/executor-cli-agent` |
| ADR | [ADR 0011](../adr/0011-cli-agent-executor.md) |
| Gate | `toolExecuting` + owned-caller (`sender === localNodeId`) unless `--allow-cli-agent-public` |
| Live proof | `MESH_CLI_AGENT_LIVE=1` unit matrix + `tests/e2e/cli-agent-gate.test.ts` |

## What did *not* ship (still true)

- A general `PolicyEngine` / trust-profile classifier. The owned-caller check is not that port — do not rename it into one in docs.
- Failover / checkpoint continuation for tool-executing side effects (explicitly unsupported).
- Client-steered model/mode/reasoning hints.

## Original research (still useful)

| | Where |
|---|---|
| Research, draft architecture, CEO + eng review findings | [`docs/research/2026-07-27-acpx-cli-agent-executor.md`](../research/2026-07-27-acpx-cli-agent-executor.md) |
| Backlog entry | [`TODOS.md`](../../TODOS.md) T2 |
| Library entry | [`docs/LIBRARIES.md`](../LIBRARIES.md) §18 |
| Cancellation is `AbortSignal`-only | [ADR 0006](../adr/0006-executor-cancellation-abortsignal.md) |

## Archived Gate 0 / spikes

Kept for archaeology. Boxes that stay unchecked are **remaining product gaps**, not “do not merge” gates.

- [x] Concrete operator use case (personal owned LAN / loopback coding node)
- [x] Process-tree kill + fake ACPX contract tests
- [x] Live NDJSON mapping against current ACPX (`agent_message_chunk` / `stopReason`)
- [ ] ACPX version pin / `health()`-time compatibility check
- [ ] True trust-profile / `PolicyEngine` classification of tool-executing executors
- [ ] Per-agent model/mode allowlists (v1 has none)

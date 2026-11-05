# ADR 0026 — Executors report the usage their models track

**Status:** Accepted
**Date:** 2026-11-04
**Deciders:** first phase (A0) of the [admin console design](../specs/2026-11-04-admin-console-design.md)

## Context

The protocol has carried a `usage` event, with input and output token counts,
since M1. No executor ever sent one. The admin console is meant to chart token
usage, model, latency, thinking and cost per agent, and the owner's direction
was that those figures come from the models themselves, which already track
them, not from estimates the node invents.

## Decision

1. **The `usage` event gains optional fields:** `reasoningTokens`, `model`,
   `loadMs`, `promptMs`, `generateMs` and `costUsd`. Each is present only when
   the model reported it. Absent means "not reported", and nothing downstream
   may turn it into zero. The schema stays strict, so an unknown field, a
   negative count or a non-finite duration is refused.

2. **Executors send one `usage` event, before the terminal event,** when their
   model reports anything. The shared executor contract enforces "at most
   once, before the end, schema-valid" for every executor.
   - **Ollama** reads its final chunk: `prompt_eval_count`, `eval_count`,
     `model`, and the three durations, converted from nanoseconds. Ollama does
     not count thinking tokens separately, so it never sets `reasoningTokens`.
     A final chunk with no counts yields no usage event.
   - **cli-agent** reads the mesh's simple `{"type":"usage"}` line and ACP's
     `result.usage` on the final response, in camel or snake case, including
     a reported cost.
   - **The fake executor** reports deterministic counts when asked, so tests
     and demos can assert exact totals.

3. **`costUsd` is only ever a reported cost.** An operator's price table can
   estimate cost for models that report none, but that estimate lives in the
   node's metrics, labelled as one. It never travels as `costUsd`.

4. **No content.** The event carries counts, durations and a model name. A
   field for a model's reasoning text would be refused by the schema, and
   `events-v1.json` pins that refusal for other implementations (invariants 9
   and 10).

## Consequences

A client that pins the exact event list sees one more event from executors
that now report usage. The protocol always allowed it, and the mesh's own
clients ignore event types they do not render.

Other-language implementations get `packages/protocol/tests/goldens/events-v1.json`,
which pins every event type's shape and canonical form, including a usage
event with every optional field.

A peer's usage event, relayed by a forwarding node, is that peer's claim about
work it ran (invariant 2), and anything that records it should label it so.

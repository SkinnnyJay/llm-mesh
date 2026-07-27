# ADR 0006 — Executor cancellation is AbortSignal-only (no separate `cancel(executionId)`)

**Status:** Accepted
**Date:** 2026-07-27
**Deciders:** project design, surfaced during ACPX CLI-agent executor review (see `docs/research/2026-07-27-acpx-cli-agent-executor.md`)

## Context

Two documents in this repo describe the `Executor` port with different cancellation shapes:

- `docs/research/research-02.md` §13 declares:
  ```ts
  export interface Executor {
    readonly id: ExecutorId;
    inspect(signal?: AbortSignal): Promise<ExecutorCapabilities>;
    execute(request: ExecutionRequest, context: ExecutionContext): AsyncIterable<ExecutionEvent>;
    cancel(executionId: ExecutionId): Promise<void>;
    health(signal?: AbortSignal): Promise<ExecutorHealth>;
  }
  ```
  — a separate, out-of-band `cancel(executionId)` method.

- `docs/superpowers/plans/2026-07-25-m1a-in-process-harness.md` Task 8 declares a simplified interface with **no `cancel()` method** — only `execute(request, context: { signal?: AbortSignal })`.

- `docs/adr/0001-protocol-wire-invariants.md` §7 already leans toward the second shape: "Every run accepts `AbortSignal` (or transport cancel)."

This inconsistency was latent until the ACPX CLI-agent executor design pass tried to implement `cancel(executionId)` for a **subprocess-backed** executor and found it requires real infrastructure the port doesn't otherwise need: a live registry mapping execution ids to running child-process handles, populated before the first event is yielded, cleaned up on every exit path, and safe against cancel/complete races — none of which is needed if cancellation flows through the same `AbortSignal` already passed into `execute()`.

Ollama (HTTP-backed) can support either shape cheaply (an `AbortController` maps to both `fetch`'s `signal` option and a `cancel(executionId)` lookup). A subprocess-backed executor cannot support `cancel(executionId)` cheaply — it needs a same-call-stack signal.

## Decision

The `Executor` port's **only** cancellation mechanism is the `AbortSignal` passed via `ExecutionContext` into `execute()`. There is **no** separate `cancel(executionId)` method on the `Executor` interface.

```ts
export interface ExecutionContext {
  readonly signal?: AbortSignal;
  // ... other per-call context fields as needed
}

export interface Executor {
  readonly id: ExecutorId;
  inspect(signal?: AbortSignal): Promise<ExecutorCapabilities>;
  execute(request: ExecutionRequest, context: ExecutionContext): AsyncIterable<ExecutionEvent>;
  health(signal?: AbortSignal): Promise<ExecutorHealth>;
}
```

Out-of-band cancellation — a client sends a cancel request over a transport, on a different call stack than the one running `execute()` — is a **`node-core` responsibility, not an `Executor` responsibility**:

1. When `node-core` calls `execute()`, it creates an `AbortController` and stores it in a map keyed by `requestId`/`executionId`, scoped to the lifetime of that request.
2. A transport-level cancel message resolves to `controller.abort()` on the matching map entry.
3. `node-core` removes the entry from the map on every terminal outcome (`completed`, `failed`, or abort) — not just the abort path — to avoid a memory leak.
4. Calling `.abort()` on an already-settled `AbortController` is a native no-op; `node-core` does not need extra idempotency handling for the "cancel arrived after completion" race.

Adapter obligations:

- Every `Executor` implementation MUST observe `context.signal` and stop work promptly when it fires (already true for the fake executor's abort-mid-stream behavior in the M1a plan).
- HTTP-backed adapters (Ollama) pass `context.signal` straight through to `fetch`.
- Any future subprocess-backed adapter MUST register an `abort` listener on `context.signal` **before** yielding its first event, and on abort must kill the **full process tree** it spawned (not just the direct child) — this is adapter-internal implementation detail, not part of the port.

`docs/research/research-02.md`'s `cancel(executionId)` method is superseded by this ADR. The document is not being edited to match (it's a frozen research artifact), but implementations follow this ADR, not that interface, on this point.

## Consequences

- `Executor` stays a 3-method port (`inspect`, `execute`, `health`) instead of 4 — simpler contract suite, one less thing every adapter must implement correctly.
- `node-core` owns all cancellation bookkeeping (the `requestId → AbortController` map) in one place, instead of every adapter reinventing an execution-id registry.
- Adapters that don't need out-of-band cancellation (anything driven entirely by the same call stack, e.g. the fake executor) need zero extra code beyond honoring the signal they already receive.
- This resolves the blocking question for any future subprocess-backed `Executor` adapter (e.g. a CLI-agent executor, if ever built per `docs/research/2026-07-27-acpx-cli-agent-executor.md`) without needing a process registry keyed by execution id — it only needs to react to its own `AbortSignal` and handle process-tree cleanup, which is required regardless of cancellation source (timeout, abort, or crash).
- `ExecutionContext` is now the single place additional per-call cancellation-adjacent fields (e.g. a deadline) would go, keeping `Executor` method signatures stable as those needs grow.

## Rejected alternatives

- **Keep both `AbortSignal` and `cancel(executionId)`.** Two sources of truth for "should this stop," and every adapter has to keep them consistent (does aborting the signal also need to internally call `cancel`? does `cancel` need to also trigger the signal?). Redundant complexity with no adapter that actually needs both.
- **Keep only `cancel(executionId)`, drop `AbortSignal` from context.** Loses idiomatic JS cancellation composition (`fetch`, `child_process` kill-on-abort patterns, `p-timeout` all compose on `AbortSignal` natively — see `docs/LIBRARIES.md` §2). Would force every adapter to build its own execution-id bookkeeping even when a same-call-stack signal is sufficient, which is the common case.

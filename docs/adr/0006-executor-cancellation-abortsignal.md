# ADR 0006 — Executor cancellation is AbortSignal-only (no separate `cancel(executionId)`)

**Status:** Accepted  
**Date:** 2026-07-27  
**Deciders:** project design

## Context

A separate `cancel(executionId)` method on the executor port, next to an
`AbortSignal`, was considered. It is cheap for an HTTP-backed executor and not
for a subprocess-backed one, which would need a live registry mapping execution
ids to child processes, populated before the first event, cleaned up on every
exit path and safe against cancel/complete races. None of that is needed if
cancellation flows through the signal already passed to `execute()`.

## Decision

The `Executor` port's only cancellation mechanism is the `AbortSignal` on the
request. There is no `cancel(executionId)` method.

```ts
export interface ExecutorRequest {
  requestId: RequestId;
  prompt: string;
  history?: readonly { role: CheckpointRole; text: string }[];
  signal?: AbortSignal;
}

export interface Executor {
  execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent>;
}
```

Cancellation that arrives on a different call stack, such as over a transport,
belongs to the caller of `execute()`, which owns the `AbortController`.

Adapter obligations:

- Every `Executor` observes `request.signal` and stops promptly when it fires.
- HTTP-backed adapters pass the signal through to `fetch`.
- Subprocess-backed adapters listen for `abort` before yielding their first
  event, and kill the whole process tree, not only the direct child.

## Consequences

- The port stays a single method, with one less thing for every adapter to get
  right.
- The CLI-agent executor (ADR 0011) needs no process registry.

## Rejected alternatives

- **Both `AbortSignal` and `cancel(executionId)`.** Two sources of truth that
  every adapter would have to keep consistent.
- **Only `cancel(executionId)`.** Loses the composition `fetch` and process
  handling already give `AbortSignal`, and forces bookkeeping on every adapter.

# Extending

Adapters live in `adapters/` and implement an interface from a core package. Core packages never import an adapter; `apps/mesh-node` wires them together. Read [the invariants](../AGENTS.md#non-negotiable-invariants) first. A new dependency needs an [ADR](adr/) and an entry in [LIBRARIES.md](LIBRARIES.md).

| Interface | Defined in | Existing adapters | Contract suite |
|---|---|---|---|
| `Executor` | `@mesh/node-core` | `executor-ollama`, `executor-cli-agent` | `@mesh/testing/executor-contract` |
| `PeerTransport` | `@mesh/protocol` | `transport-http`, `transport-libp2p` | `@mesh/testing/transport-contract` |
| `SessionStore` | `@mesh/sessions` | `session-sqlite` | `@mesh/testing/session-store-contract` |

There is no plugin loader. A new adapter is a new workspace plus the wiring in `mesh-node`.

## Adding an executor

An executor takes a prompt and yields execution events:

```ts
export interface Executor {
  execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent>;
}
```

`ExecutorRequest` holds `requestId`, `prompt`, optional `history` (earlier turns, oldest first) and an optional `AbortSignal` that you must honor. Yield `accepted` with sequence 0, then `token` events, at most one `usage`, then `completed` or `failed`, numbering events without gaps. [The fake executor](../packages/node-core/src/fake-executor.ts) is the smallest example.

1. Create `adapters/executor-<name>/`, using an existing executor adapter as the layout.
2. Run `describeExecutorContract` in `tests/<name>-executor.test.ts`. The `contract` test project picks up files with that name pattern.
3. Add the kind to `EXECUTOR_KINDS` in [`apps/mesh-node/src/options.ts`](../apps/mesh-node/src/options.ts).
4. Construct it in [`apps/mesh-node/src/executor-factory.ts`](../apps/mesh-node/src/executor-factory.ts). Set `toolExecuting` if it can touch files or run commands; that keeps it from being a default and out of `"*"` grant scopes.
5. Add the dependency to `apps/mesh-node/package.json`, then run `npm install` and `npm run verify`.

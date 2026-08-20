# ADR 0011 — CLI-agent executor subprocess interface

**Date:** 2026-07-28  
**Status:** Accepted  
**Supersedes:** Nothing (new decision)  
**Related:** [ADR 0006](0006-executor-cancellation-abortsignal.md) (AbortSignal cancellation), [LIBRARIES §18](../LIBRARIES.md#18-acpx-cli-agent-executor), [T2 deferred spec](../superpowers/specs/2026-07-27-t2-cli-agent-executor-deferred-spec.md)

---

## Context

The mesh `Executor` port is a pure streaming interface. Until now the only non-fake executor was Ollama (stateless HTTP chat). An operator asked to run a local coding agent (Claude Code / Codex / Cursor via `acpx`) as an executor. The T2 deferred spec listed three pre-conditions; this ADR records what we actually satisfied vs what we still do not claim:

1. **Owned-caller / bind gate (shipped; not a general `PolicyEngine`)** — D0 adds `toolExecuting: boolean` to `NodeCapabilities` and a per-request `PolicyDeny` when `toolExecutingExecutor: true` and `sender !== localNodeId` unless `--allow-cli-agent-public`. Startup refuses non-loopback binds without that flag. This is identity equality + an escape hatch, not trust-profile placement.

2. **Concrete operator use case** — a node-operator use case exists (personal owned LAN, single-node).

3. **Open spikes closed enough to ship:**
   - Live ACPX JSON-RPC mapping (`agent_message_chunk` / `stopReason`) plus mesh-simplified fake NDJSON for CI
   - Hardcoded argv floors (`--deny-all`, no `--approve-all`)
   - Version pin: `acpx` optional, looked up by PATH; tests use a fake binary
   - Process-tree kill: `process.kill(-pid, 'SIGKILL')` with `detached: true`

---

## Decision

Implement `adapters/executor-cli-agent` (`@mesh/executor-cli-agent`) as a thin subprocess adapter:

### Subprocess interface

ACPX 0.5+ places global flags **before** the agent command. Mesh spawns:

```
spawn(binary, [
  "--format", "json",
  "--deny-all",          // non-interactive; --approve-all remains denylisted
  "--json-strict",
  "--auth-policy", "fail", // missing/expired OAuth → "Authentication required" (no hang)
  "--timeout", "120",    // default; overridable via --cli-agent-timeout-seconds
  agent,                 // claude | codex | cursor
  "exec", "-f", "-",     // prompt on stdin
], {
  cwd: workspaceRoot,   // immovable
  env: allowlist,       // PATH, HOME, TMPDIR + per-agent auth defaults + operator extras
  stdio: ["pipe","pipe","pipe"],
  detached: true,       // own process group for tree-kill
})
```

Prompt is written to stdin; subprocess closes stdin signals end of input.

Supported `--cli-agent-agent` values: `claude`, `codex`, `cursor` (alias `cursor-agent` → `cursor`). Unknown agents fail at node startup.

### NDJSON wire protocol (stdout)

The adapter accepts **two** shapes on stdout (line-delimited JSON):

| Source | Shape | Action |
|---|---|---|
| Mesh-simplified (fake / bridges) | `{"type":"text","text":"..."}` | yield token |
| Mesh-simplified | `{"type":"done"}` | yield completed |
| Mesh-simplified | `{"type":"error","message":"..."}` | yield EXECUTOR_UNAVAILABLE |
| Current `acpx --format json` | ACP `session/update` + `agent_message_chunk` | yield token from `content.text` |
| Current `acpx --format json` | JSON-RPC result with `stopReason` | yield completed |
| Current `acpx --format json` | JSON-RPC `error` | yield EXECUTOR_UNAVAILABLE |
| other | any other line | skip silently |

Non-zero exit without a terminal event → `INTERNAL` error.

### Security floors (hardcoded, not configurable)

1. **argv array only** — `spawn(binary, args)`, never `exec(shellString)`
2. **env allowlist** — only `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP` + per-agent auth defaults (`ANTHROPIC_*` / `OPENAI_*` / `CURSOR_API_KEY`) + operator-specified extras
3. **cwd immovable** — set at construction time from `workspaceRoot`; request data never touches it
4. **argv denylist** — construction throws if any argv element is `--agent`, `--mcp-config`, `--cwd`, or `--approve-all`
5. **process-tree kill** — `process.kill(-child.pid, 'SIGKILL')` on `AbortSignal` abort (`detached: true` ensures child has its own pgid)
6. **default permissions** — `--deny-all` (tools denied in non-interactive mesh runs; never `--approve-all`)

### Failover: explicitly not supported

Tool-executing side-effects are not replayable. The cli-agent executor does not implement session continuity. Any attempt to restart execution after abort starts a fresh subprocess with no prior context. Operators requiring failover must use a different executor.

### D0 capability gate

`NodeCapabilitiesSchema` gains `toolExecuting?: boolean`. When `true` in a node's advertised capabilities, callers know the node's executor can run shell commands.

At the in-process-node level, `toolExecutingExecutor: true` + `allowCliAgentPublic: false` → any request whose `sender` is not the local node's id is rejected with `PolicyDeny("tool-executing executor requires owned caller")`.

At `startNode`, `executor: "cli-agent"` on a non-loopback bind without `allowCliAgentPublic: true` → startup error. This prevents accidental exposure.

**Operator note:** `mesh-client` always has a different identity than the node, so chat against a cli-agent node requires `--allow-cli-agent-public` even on loopback. The loopback bind restriction only covers accidental LAN exposure of the bind address.

---

## Consequences

**Good:**
- Hardcoded security floors cannot be loosened by request data or config mistakes
- Process-tree kill prevents orphan agents that continue consuming resources after abort
- Gate is stateless (identity check, no peer-list lookup), simple to reason about
- Fake binary enables CI tests without acpx installed
- Failover unsupported is explicit — better than silent partial support

**Bad / constraints:**
- `acpx` must be on PATH or the operator must pass `--cli-agent-binary`; binary-missing = `EXECUTOR_UNAVAILABLE` at first use (not startup)
- Single-flight only: one request at a time per executor instance (no multiplexing)
- No session continuity: prompt history replayed as stdin on every call (same as Ollama strategy)
- `allowCliAgentPublic` on non-loopback exposes high-blast-radius execution; the double-opt-in (also requires `--insecure` or TLS) limits accident surface

---

## Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| One adapter per agent CLI (Claude, Codex, Cursor) | Duplicates effort; ACPX already normalises the surface |
| Client-supplied argv flags | Request data influencing argv is the primary attack surface; rejected categorically |
| Shell string spawn | `exec(shellString)` is trivially injectable; rejected |
| Failover via checkpoint | Tool-executing side effects are not checkpointable; rejected |
| Always restrict to `localOnly` policy | Too coarse — blocks multi-node setups where the operator owns all nodes |

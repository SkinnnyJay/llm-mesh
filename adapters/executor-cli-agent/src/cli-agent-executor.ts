import { spawn } from "node:child_process";
import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";

/**
 * Flags that must never appear anywhere in the constructed argv.
 * These allow an attacker to redirect the agent, change config, or
 * approve arbitrary actions without the operator's knowledge.
 */
const DENIED_FLAGS = ["--agent", "--mcp-config", "--cwd", "--approve-all"] as const;

/**
 * Minimum env var allowlist: enough for the process to find its binary and
 * write temp files. Operators may extend via `allowedEnv`.
 */
const BASE_ALLOWED_ENV = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP"] as const;

/**
 * Agents that ACPX (and this adapter) support for the mesh POC.
 * `cursor-agent` is accepted as an alias for `cursor`.
 */
export const CLI_AGENT_NAMES = ["claude", "codex", "cursor"] as const;
export type CliAgentName = (typeof CLI_AGENT_NAMES)[number];

/** Default auth-related env keys forwarded per agent (in addition to BASE_ALLOWED_ENV). */
export const CLI_AGENT_DEFAULT_ENV: Record<CliAgentName, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_API_KEY"],
  codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
  cursor: ["CURSOR_API_KEY"],
};

const MAX_REASON_LENGTH = 200;

/** Default ACPX `--timeout` (seconds). Cursor cold-starts can exceed 60s. */
export const DEFAULT_CLI_AGENT_TIMEOUT_SECONDS = 120;

export interface CliAgentExecutorOptions {
  /**
   * Binary to spawn. Must be on PATH or an absolute path. Defaults to "acpx".
   * Behind MESH_CLI_AGENT_LIVE=1 guard in integration tests; fake binary used
   * in unit/contract tests.
   */
  binary?: string;
  /**
   * Agent name forwarded to the binary: `claude`, `codex`, or `cursor`
   * (`cursor-agent` is normalized to `cursor`). One instance = one agent.
   */
  agent: string;
  /**
   * Immovable working directory for the spawned subprocess. Set at
   * construction time; request data never influences it.
   */
  workspaceRoot: string;
  /**
   * Extra environment variable names to forward from the host process.
   * Combined with the built-in base allowlist and per-agent auth defaults.
   */
  allowedEnv?: readonly string[];
  /**
   * When true, skip the per-agent default auth env keys (only BASE + allowedEnv).
   * Useful for the fake binary in tests.
   */
  omitDefaultAgentEnv?: boolean;
  /**
   * ACPX global `--timeout` in seconds. Bounds how long the agent may run
   * before ACPX aborts; mesh AbortSignal remains the primary cancel path.
   * Set `0` to omit the flag (operator relies on AbortSignal / process kill only).
   */
  timeoutSeconds?: number;
}

/**
 * Creates an {@link Executor} that runs a coding agent via ACPX (or a compatible
 * fake binary).
 *
 * ACPX 0.5+ argv (global flags before the agent command):
 * ```
 * spawn(binary, ["--format", "json", "--deny-all", "--json-strict", agent, "exec", "-f", "-"], …)
 * ```
 * Prompt is written to stdin (`-f -`). Stdout is NDJSON — either:
 *   - mesh-simplified: `{type:"text"|"done"|"error", …}` (fake binary / bridges)
 *   - ACP JSON-RPC (current `acpx --format json`): `session/update` chunks + `stopReason`
 *
 * Security floors (enforced unconditionally):
 * 1. argv is an array — never a shell string.
 * 2. env is an allowlist subset of the host environment.
 * 3. cwd is `workspaceRoot`, set at construction time.
 * 4. Denied flags ({@link DENIED_FLAGS}) must not appear in the argv.
 * 5. AbortSignal kills the entire process group (orphan prevention).
 * 6. Default permissions are `--deny-all` (non-interactive; no `--approve-all`).
 *
 * Failover is explicitly **not supported**: tool-executing side-effects are
 * not replayable. Any failover attempt must be handled above this layer.
 */
export function createCliAgentExecutor(options: CliAgentExecutorOptions): Executor {
  const binary = options.binary ?? "acpx";
  const agent = normalizeCliAgentName(options.agent);
  const { workspaceRoot } = options;

  const allowedEnvKeys = new Set([
    ...BASE_ALLOWED_ENV,
    ...(options.omitDefaultAgentEnv ? [] : CLI_AGENT_DEFAULT_ENV[agent]),
    ...(options.allowedEnv ?? []),
  ]);

  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_CLI_AGENT_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) {
    throw new Error(
      `cli-agent executor: timeoutSeconds must be a non-negative integer, got ${timeoutSeconds}`,
    );
  }

  // Global flags first — acpx 0.5+ rejects `--format` on the `exec` subcommand.
  const argv = [
    "--format",
    "json",
    "--deny-all",
    "--json-strict",
    ...(timeoutSeconds > 0 ? (["--timeout", String(timeoutSeconds)] as const) : []),
    agent,
    "exec",
    "-f",
    "-",
  ];
  assertNoDeniedFlags(argv);

  return {
    async *execute(request: ExecutorRequest): AsyncIterable<ExecutionEvent> {
      const signal = request.signal;
      const isAborted = (): boolean => signal?.aborted ?? false;
      let sequence = 0;
      const failure = (code: MeshErrorCode, message: string): ExecutionEvent => ({
        requestId: request.requestId,
        sequence: sequence++,
        type: "failed",
        error: publicError(code, message),
      });
      const cancelled = (): ExecutionEvent =>
        failure(MeshErrorCode.Cancelled, "execution cancelled");

      if (isAborted()) {
        yield cancelled();
        return;
      }

      const env = buildEnv(allowedEnvKeys);

      const child = spawn(binary, argv, {
        cwd: workspaceRoot,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // detached = own process group so we can tree-kill on abort
        detached: true,
      });

      let abortHandler: (() => void) | undefined;
      if (signal !== undefined) {
        abortHandler = () => killTree(child.pid);
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      // Write prompt to stdin; close it so the subprocess knows input is done.
      child.stdin.write(request.prompt, "utf8");
      child.stdin.end();

      try {
        yield { requestId: request.requestId, sequence: sequence++, type: "accepted" };

        let buffer = "";
        let finished = false;

        try {
          for await (const chunk of child.stdout) {
            if (isAborted()) {
              yield cancelled();
              return;
            }

            buffer += (chunk as Buffer).toString("utf8");
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              if (isAborted()) {
                yield cancelled();
                return;
              }

              const event = parseLine(line, request.requestId, sequence);
              if (event === null) continue;
              sequence++;
              yield event;

              if (event.type === "completed" || event.type === "failed") {
                finished = true;
                return;
              }
            }
          }
        } catch {
          // stdout closed with an error (e.g. SIGKILL stream reset).
          if (isAborted()) {
            yield cancelled();
            return;
          }
          yield failure(MeshErrorCode.Internal, "cli-agent stdout stream error");
          return;
        }

        if (isAborted()) {
          yield cancelled();
          return;
        }

        // Process closed stdout without a done/error line.
        if (!finished) {
          const exitCode = await waitForExit(child);
          if (exitCode === 0) {
            yield { requestId: request.requestId, sequence: sequence++, type: "completed" };
          } else {
            yield failure(
              MeshErrorCode.Internal,
              `cli-agent process exited with code ${exitCode}`,
            );
          }
        }
      } finally {
        if (abortHandler !== undefined && signal !== undefined) {
          signal.removeEventListener("abort", abortHandler);
        }
        // Ensure the process is cleaned up even on early return.
        killTree(child.pid);
      }
    },
  };
}

/** Normalize and validate a CLI agent name. Throws on unknown agents. */
export function normalizeCliAgentName(raw: string): CliAgentName {
  const trimmed = raw.trim();
  if (trimmed.startsWith("--")) {
    throw new Error(`cli-agent executor: argv contains denied flag prefix in agent "${trimmed}"`);
  }
  const alias = trimmed === "cursor-agent" ? "cursor" : trimmed;
  if ((CLI_AGENT_NAMES as readonly string[]).includes(alias)) {
    return alias as CliAgentName;
  }
  throw new Error(
    `cli-agent executor: unknown agent "${raw}" (expected ${CLI_AGENT_NAMES.join(", ")}, or cursor-agent)`,
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface NdjsonLine {
  type?: unknown;
  text?: unknown;
  message?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  jsonrpc?: unknown;
}

function parseLine(
  line: string,
  requestId: string,
  sequence: number,
): ExecutionEvent | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let parsed: NdjsonLine;
  try {
    parsed = JSON.parse(trimmed) as NdjsonLine;
  } catch {
    return null;
  }

  // Mesh-simplified protocol (fake binary / bridges).
  if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text.length > 0) {
    return { requestId, sequence, type: "token", text: parsed.text };
  }
  if (parsed.type === "done") {
    return { requestId, sequence, type: "completed" };
  }
  if (parsed.type === "error") {
    const message =
      typeof parsed.message === "string" ? truncate(parsed.message) : "cli-agent reported an error";
    return {
      requestId,
      sequence,
      type: "failed",
      error: publicError(MeshErrorCode.ExecutorUnavailable, message),
    };
  }

  // Current acpx --format json: ACP JSON-RPC session traffic.
  if (parsed.method === "session/update") {
    const params = asRecord(parsed.params);
    const update = asRecord(params?.["update"]);
    if (update?.["sessionUpdate"] === "agent_message_chunk") {
      const content = asRecord(update["content"]);
      const text = content?.["text"];
      if (typeof text === "string" && text.length > 0) {
        return { requestId, sequence, type: "token", text };
      }
    }
    return null;
  }

  if (parsed.result !== undefined) {
    const result = asRecord(parsed.result);
    if (typeof result?.["stopReason"] === "string") {
      return { requestId, sequence, type: "completed" };
    }
    return null;
  }

  if (parsed.error !== undefined) {
    const err = asRecord(parsed.error);
    const message =
      typeof err?.["message"] === "string"
        ? truncate(err["message"])
        : "cli-agent reported an error";
    return {
      requestId,
      sequence,
      type: "failed",
      error: publicError(MeshErrorCode.ExecutorUnavailable, message),
    };
  }

  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function assertNoDeniedFlags(argv: readonly string[]): void {
  for (const arg of argv) {
    for (const denied of DENIED_FLAGS) {
      if (arg === denied || arg.startsWith(`${denied}=`)) {
        throw new Error(`cli-agent executor: argv contains denied flag "${denied}"`);
      }
    }
  }
}

function buildEnv(allowedKeys: Set<string>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = process.env[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    // Negative pid kills the entire process group (Unix/macOS).
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already dead or no permission — acceptable.
  }
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
    child.once("error", () => resolve(1));
  });
}

function truncate(value: string): string {
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}

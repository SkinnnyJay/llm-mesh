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

const MAX_REASON_LENGTH = 200;

export interface CliAgentExecutorOptions {
  /**
   * Binary to spawn. Must be on PATH or an absolute path. Defaults to "acpx".
   * Behind MESH_CLI_AGENT_LIVE=1 guard in integration tests; fake binary used
   * in unit/contract tests.
   */
  binary?: string;
  /**
   * Agent name forwarded to the binary, e.g. "claude" or "codex".
   * One instance = one agent. Must not begin with "--".
   */
  agent: string;
  /**
   * Immovable working directory for the spawned subprocess. Set at
   * construction time; request data never influences it.
   */
  workspaceRoot: string;
  /**
   * Extra environment variable names to forward from the host process.
   * Combined with the built-in base allowlist.
   */
  allowedEnv?: readonly string[];
}

/**
 * Creates an {@link Executor} that runs a coding agent via a subprocess.
 *
 * Protocol: the binary is spawned with `[agent, "exec", "--format", "json"]`.
 * The prompt is written to stdin. Stdout carries NDJSON:
 *   - `{"type":"text","text":"..."}` — a content token
 *   - `{"type":"done"}` — stream complete
 *   - `{"type":"error","message":"..."}` — executor-level error
 * Non-zero exit without a `done` or `error` line is treated as INTERNAL.
 *
 * Security floors (enforced unconditionally):
 * 1. argv is an array — never a shell string.
 * 2. env is an allowlist subset of the host environment.
 * 3. cwd is `workspaceRoot`, set at construction time.
 * 4. Denied flags ({@link DENIED_FLAGS}) must not appear in the argv.
 * 5. AbortSignal kills the entire process group (orphan prevention).
 *
 * Failover is explicitly **not supported**: tool-executing side-effects are
 * not replayable. Any failover attempt must be handled above this layer.
 */
export function createCliAgentExecutor(options: CliAgentExecutorOptions): Executor {
  const binary = options.binary ?? "acpx";
  const { agent, workspaceRoot } = options;

  const allowedEnvKeys = new Set([
    ...BASE_ALLOWED_ENV,
    ...(options.allowedEnv ?? []),
  ]);

  // Build the fixed argv and validate it at construction time so bad config
  // is caught before any request arrives.
  const argv = [agent, "exec", "--format", "json"];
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface NdjsonLine {
  type?: unknown;
  text?: unknown;
  message?: unknown;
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
  return null;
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

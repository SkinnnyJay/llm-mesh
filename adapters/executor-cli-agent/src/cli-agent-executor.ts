import { spawn } from "node:child_process";
import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";
import { MAX_MODEL_NAME_CHARS, type UsageEvent } from "@mesh/protocol";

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
const MAX_STDOUT_BUFFER_BYTES = 256 * 1024;

/** Default ACPX `--timeout` (seconds). Cursor cold-starts can exceed 60s. */
export const DEFAULT_CLI_AGENT_TIMEOUT_SECONDS = 120;

export interface CliAgentExecutorOptions {
  /** Binary to spawn (PATH name or absolute path). Defaults to `"acpx"`. */
  binary?: string;
  /** Agent: `claude` | `codex` | `cursor` (`cursor-agent` → `cursor`). */
  agent: string;
  /** Immovable cwd; request data never influences it. */
  workspaceRoot: string;
  /** Extra env names to forward (plus base + per-agent auth defaults). */
  allowedEnv?: readonly string[];
  /** Skip per-agent auth defaults (tests / fake binary). */
  omitDefaultAgentEnv?: boolean;
  /** ACPX `--timeout` seconds; `0` omits the flag. AbortSignal still cancels. */
  timeoutSeconds?: number;
  /**
   * Process spawner. Defaults to `node:child_process`'s. Exists so tests can
   * script the child's stdout, which is the only way to reach the NDJSON
   * parser and the two wire shapes it handles.
   */
  spawn?: typeof spawn;
}

/**
 * Build ACPX 0.5+ global argv (flags before the agent command).
 * `--auth-policy fail` makes missing/expired Claude OAuth fail fast with
 * "Authentication required" instead of hanging until `--timeout`.
 */
export function buildCliAgentArgv(agent: CliAgentName, timeoutSeconds: number): string[] {
  return [
    "--format",
    "json",
    "--deny-all",
    "--json-strict",
    "--auth-policy",
    "fail",
    ...(timeoutSeconds > 0 ? (["--timeout", String(timeoutSeconds)] as const) : []),
    agent,
    "exec",
    "-f",
    "-",
  ];
}

/**
 * Executor that spawns ACPX (or a compatible fake) and maps stdout to mesh events.
 *
 * Argv (ACPX 0.5+): `--format json --deny-all --json-strict --auth-policy fail [--timeout N] <agent> exec -f -`
 * with the prompt on stdin. Parses mesh-simplified NDJSON and ACP JSON-RPC chunks.
 * Failover is unsupported (tool side-effects are not replayable).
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

  const spawnProcess = options.spawn ?? spawn;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_CLI_AGENT_TIMEOUT_SECONDS;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) {
    throw new Error(
      `cli-agent executor: timeoutSeconds must be a non-negative integer, got ${timeoutSeconds}`,
    );
  }

  // Global flags first — acpx 0.5+ rejects `--format` on the `exec` subcommand.
  // Agent is the only operator-chosen token; normalizeCliAgentName rejects `--*`.
  const argv = buildCliAgentArgv(agent, timeoutSeconds);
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

      const child = spawnProcess(binary, argv, {
        cwd: workspaceRoot,
        env,
        // Stdout is the structured protocol. Diagnostics are neither part of
        // that protocol nor safe to surface, so do not leave an undrained pipe
        // that could block a noisy child process.
        stdio: ["pipe", "pipe", "ignore"],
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
            if (Buffer.byteLength(buffer, "utf8") > MAX_STDOUT_BUFFER_BYTES) {
              yield failure(
                MeshErrorCode.ResourceExceeded,
                "cli-agent stdout buffer exceeded byte budget",
              );
              return;
            }
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              if (isAborted()) {
                yield cancelled();
                return;
              }

              for (const event of parseCliAgentLine(line, request.requestId, sequence)) {
                sequence++;
                yield event;
                if (event.type === "completed" || event.type === "failed") {
                  finished = true;
                  return;
                }
              }
            }
          }

          // stdout closed: a final line without a trailing newline is still a
          // real line. Dropping it reported success for a failed run.
          if (buffer.length > 0) {
            const events = parseCliAgentLine(buffer, request.requestId, sequence);
            buffer = "";
            for (const event of events) {
              sequence++;
              yield event;
              if (event.type === "completed" || event.type === "failed") {
                finished = true;
                break;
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

/**
 * The events one line of agent output stands for, numbered from `sequence`.
 * Usually none or one; a final ACP result that carries usage is two, the usage
 * and then the completion, so the usage is never lost behind the terminal event.
 */
export function parseCliAgentLine(
  line: string,
  requestId: string,
  sequence: number,
): ExecutionEvent[] {
  const trimmed = line.trim();
  if (trimmed === "") return [];
  let parsed: NdjsonLine;
  try {
    parsed = JSON.parse(trimmed) as NdjsonLine;
  } catch {
    return [];
  }

  // Mesh-simplified protocol (fake binary / bridges).
  if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text.length > 0) {
    return [{ requestId, sequence, type: "token", text: parsed.text }];
  }
  if (parsed.type === "usage") {
    const usage = usageFrom(asRecord(parsed));
    return usage === null ? [] : [{ requestId, sequence, type: "usage", ...usage }];
  }
  if (parsed.type === "done") {
    return [{ requestId, sequence, type: "completed" }];
  }
  if (parsed.type === "error") {
    const message =
      typeof parsed.message === "string" ? truncate(parsed.message) : "cli-agent reported an error";
    return [
      {
        requestId,
        sequence,
        type: "failed",
        error: publicError(MeshErrorCode.ExecutorUnavailable, message),
      },
    ];
  }

  // Current acpx --format json: ACP JSON-RPC session traffic.
  if (parsed.method === "session/update") {
    const params = asRecord(parsed.params);
    const update = asRecord(params?.["update"]);
    if (update?.["sessionUpdate"] === "agent_message_chunk") {
      const content = asRecord(update["content"]);
      const text = content?.["text"];
      if (typeof text === "string" && text.length > 0) {
        return [{ requestId, sequence, type: "token", text }];
      }
    }
    return [];
  }

  if (parsed.result !== undefined) {
    const result = asRecord(parsed.result);
    if (typeof result?.["stopReason"] === "string") {
      const usage = usageFrom(asRecord(result["usage"]));
      return usage === null
        ? [{ requestId, sequence, type: "completed" }]
        : [
            { requestId, sequence, type: "usage", ...usage },
            { requestId, sequence: sequence + 1, type: "completed" },
          ];
    }
    return [];
  }

  if (parsed.error !== undefined) {
    const err = asRecord(parsed.error);
    const raw =
      typeof err?.["message"] === "string" ? err["message"] : "cli-agent reported an error";
    return [
      {
        requestId,
        sequence,
        type: "failed",
        error: publicError(MeshErrorCode.ExecutorUnavailable, truncate(enrichAuthHint(raw))),
      },
    ];
  }

  return [];
}

type ReportedUsage = Omit<UsageEvent, "requestId" | "sequence" | "type">;

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const amount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The first of several spellings an agent might use for one figure. */
function pick<T>(
  record: Record<string, unknown>,
  keys: readonly string[],
  read: (value: unknown) => T | undefined,
): T | undefined {
  for (const key of keys) {
    const value = read(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * What the agent reported about its own run (ADR 0026), from either the mesh's
 * simple `{"type":"usage"}` line or ACP's `result.usage`. Agents differ in
 * spelling, so both camel and snake case are read; nothing is estimated, and
 * a report with no token counts at all is no report.
 */
function usageFrom(record: Record<string, unknown> | null): ReportedUsage | null {
  if (record === null) return null;
  const inputTokens = pick(record, ["inputTokens", "input_tokens"], tokenCount);
  const outputTokens = pick(record, ["outputTokens", "output_tokens"], tokenCount);
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const reasoningTokens = pick(
    record,
    ["reasoningTokens", "reasoning_tokens", "thoughtTokens", "thought_tokens"],
    tokenCount,
  );
  const costUsd = pick(record, ["costUsd", "cost_usd", "totalCostUsd", "total_cost_usd"], amount);
  const rawModel = record["model"];
  const model =
    typeof rawModel === "string" && rawModel.length > 0 && rawModel.length <= MAX_MODEL_NAME_CHARS
      ? rawModel
      : undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(model === undefined ? {} : { model }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

/** Point operators at `claude auth login` when ACPX reports auth failure. */
function enrichAuthHint(message: string): string {
  if (!/auth/i.test(message)) return message;
  if (/claude auth login/i.test(message)) return message;
  return `${message} (run: claude auth login)`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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
  if (process.platform === "win32") {
    // Windows does not support negative process-group ids. taskkill's /T
    // follows children, matching the Unix process-group cleanup below.
    const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", () => {
      // The child may already have exited, or taskkill may be unavailable.
    });
    return;
  }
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

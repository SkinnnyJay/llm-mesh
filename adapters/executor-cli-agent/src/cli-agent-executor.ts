import { spawn } from "node:child_process";
import { defined } from "@mesh/domain";
import type { ExecutionEvent, Executor, ExecutorRequest } from "@mesh/node-core";
import { buildEnv, killTree, waitForExit } from "./cli-agent-process.js";
import { createEventCursor, streamChild } from "./cli-agent-stream.js";

export { parseCliAgentLine } from "./cli-agent-parse.js";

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

function resolveTimeout(timeoutSeconds: number): number {
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) {
    throw new Error(
      `cli-agent executor: timeoutSeconds must be a non-negative integer, got ${timeoutSeconds}`,
    );
  }
  return timeoutSeconds;
}

interface CliAgentLaunch {
  binary: string;
  argv: string[];
  cwd: string;
  allowedEnvKeys: Set<string>;
  spawn: typeof spawn;
}

async function* runAgent(
  launch: CliAgentLaunch,
  request: ExecutorRequest,
): AsyncIterable<ExecutionEvent> {
  const { signal } = request;
  const cursor = createEventCursor(request);

  if (cursor.isAborted()) {
    yield cursor.cancelled();
    return;
  }

  const child = launch.spawn(launch.binary, launch.argv, {
    cwd: launch.cwd,
    env: buildEnv(launch.allowedEnvKeys),
    // Stdout is the structured protocol. Diagnostics are neither part of
    // that protocol nor safe to surface, so do not leave an undrained pipe
    // that could block a noisy child process.
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });

  // Listen for exit and errors before anything else touches the child: a missing
  // binary emits "error" on the next tick, and an unhandled one kills the node.
  const exited = waitForExit(child);
  child.stdin?.on("error", () => {
    // EPIPE when the child exits before reading the prompt; the exit code reports it.
  });

  let abortHandler: (() => void) | undefined;
  if (signal !== undefined) {
    abortHandler = () => killTree(child.pid);
    signal.addEventListener("abort", abortHandler, { once: true });
  }

  child.stdin?.write(request.prompt, "utf8");
  child.stdin?.end();

  try {
    yield cursor.accepted();
    yield* streamChild(cursor, defined(child.stdout), () => exited);
  } finally {
    if (abortHandler !== undefined && signal !== undefined) {
      signal.removeEventListener("abort", abortHandler);
    }
    killTree(child.pid);
  }
}

/**
 * Executor that spawns ACPX (or a compatible fake) and maps stdout to mesh events.
 *
 * Argv (ACPX 0.5+): `--format json --deny-all --json-strict --auth-policy fail [--timeout N] <agent> exec -f -`
 * with the prompt on stdin. Parses mesh-simplified NDJSON and ACP JSON-RPC chunks.
 * Failover is unsupported (tool side-effects are not replayable).
 */
export function createCliAgentExecutor(options: CliAgentExecutorOptions): Executor {
  const agent = normalizeCliAgentName(options.agent);
  const timeoutSeconds = resolveTimeout(
    options.timeoutSeconds ?? DEFAULT_CLI_AGENT_TIMEOUT_SECONDS,
  );
  const launch: CliAgentLaunch = {
    binary: options.binary ?? "acpx",
    // Global flags first — acpx 0.5+ rejects `--format` on the `exec` subcommand.
    // Agent is the only operator-chosen token; normalizeCliAgentName rejects `--*`.
    argv: buildCliAgentArgv(agent, timeoutSeconds),
    cwd: options.workspaceRoot,
    allowedEnvKeys: new Set([
      ...BASE_ALLOWED_ENV,
      ...(options.omitDefaultAgentEnv ? [] : CLI_AGENT_DEFAULT_ENV[agent]),
      ...(options.allowedEnv ?? []),
    ]),
    spawn: options.spawn ?? spawn,
  };
  return { execute: (request) => runAgent(launch, request) };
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

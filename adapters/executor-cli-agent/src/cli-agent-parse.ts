import { MeshErrorCode, publicError } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { asRecord, usageFrom } from "./cli-agent-usage.js";

const MAX_REASON_LENGTH = 200;
const GENERIC_FAILURE = "cli-agent reported an error";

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

interface Position {
  requestId: string;
  sequence: number;
}

function failed({ requestId, sequence }: Position, message: string): ExecutionEvent {
  return {
    requestId,
    sequence,
    type: "failed",
    error: publicError(MeshErrorCode.ExecutorUnavailable, message),
  };
}

/** The mesh-simplified NDJSON shape, or null when the line is not one of its types. */
function fromMeshLine(parsed: NdjsonLine, at: Position): ExecutionEvent[] | null {
  const { requestId, sequence } = at;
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
    const message = typeof parsed.message === "string" ? truncate(parsed.message) : GENERIC_FAILURE;
    return [failed(at, message)];
  }
  return null;
}

function fromSessionUpdate(parsed: NdjsonLine, at: Position): ExecutionEvent[] {
  const update = asRecord(asRecord(parsed.params)?.update);
  if (update?.sessionUpdate !== "agent_message_chunk") return [];
  const text = asRecord(update.content)?.text;
  if (typeof text !== "string" || text.length === 0) return [];
  return [{ requestId: at.requestId, sequence: at.sequence, type: "token", text }];
}

function fromResult(value: unknown, { requestId, sequence }: Position): ExecutionEvent[] {
  const result = asRecord(value);
  if (typeof result?.stopReason !== "string") return [];
  const usage = usageFrom(asRecord(result.usage));
  return usage === null
    ? [{ requestId, sequence, type: "completed" }]
    : [
        { requestId, sequence, type: "usage", ...usage },
        { requestId, sequence: sequence + 1, type: "completed" },
      ];
}

/** The ACP JSON-RPC shape. */
function fromRpcLine(parsed: NdjsonLine, at: Position): ExecutionEvent[] {
  if (parsed.method === "session/update") return fromSessionUpdate(parsed, at);
  if (parsed.result !== undefined) return fromResult(parsed.result, at);
  if (parsed.error !== undefined) {
    const err = asRecord(parsed.error);
    const raw = typeof err?.message === "string" ? err.message : GENERIC_FAILURE;
    return [failed(at, truncate(enrichAuthHint(raw)))];
  }
  return [];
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
  const at = { requestId, sequence };
  return fromMeshLine(parsed, at) ?? fromRpcLine(parsed, at);
}

function enrichAuthHint(message: string): string {
  if (!/auth/i.test(message)) return message;
  if (/claude auth login/i.test(message)) return message;
  return `${message} (run: claude auth login)`;
}

function truncate(value: string): string {
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}

import {
  MeshErrorCode,
  err,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import {
  ExecutionEventSchema,
  NodeCapabilitiesSchema,
  PeerRefusedError,
  PublicMeshErrorSchema,
  SessionCheckpointSchema,
  type Envelope,
  type ExecutionEvent,
  type NodeCapabilities,
  type CheckpointPushProof,
  type SignedGrant,
  type PeerConnection,
  type SessionCheckpoint,
} from "@mesh/protocol";

const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000;
/** Default wall-clock budget for small, non-streaming peer requests. */
export const DEFAULT_CONTROL_PLANE_TIMEOUT_MS = 10_000;
/** Maximum response size accepted from a non-streaming control-plane route. */
export const MAX_CONTROL_PLANE_RESPONSE_BYTES = 1_024 * 1_024;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_SSE_RESPONSE_BYTES = 1_024 * 1024;

/**
 * Bounds a non-streaming HTTP request and preserves a caller's cancellation.
 * Keep execution streams on their separate, longer execution budget.
 */
export function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_CONTROL_PLANE_TIMEOUT_MS,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<Response> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be a positive integer");
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal =
    init.signal === undefined || init.signal === null
      ? timeoutSignal
      : AbortSignal.any([init.signal, timeoutSignal]);
  return fetchImpl(input, { ...init, signal });
}

/**
 * Reads a small JSON control-plane response without allowing a peer to make
 * the process buffer an unbounded body. The response is cancelled on a limit
 * violation so the connection can be reclaimed immediately.
 */
export async function readJsonWithLimit(
  response: Response,
  maxBytes: number = MAX_CONTROL_PLANE_RESPONSE_BYTES,
): Promise<unknown> {
  const bytes = await readResponseBytesWithLimit(response, maxBytes);
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Reads a bounded non-streaming response body for callers that do not use JSON. */
export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number = MAX_CONTROL_PLANE_RESPONSE_BYTES,
): Promise<Uint8Array> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive integer");
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    await response.body?.cancel();
    throw new Error("mesh http transport: control-plane response exceeds peer byte budget");
  }
  if (response.body === null) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("mesh http transport: control-plane response exceeds peer byte budget");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function fetchCapabilities(baseUrl: string): Promise<NodeCapabilities> {
  const response = await fetchWithTimeout(`${baseUrl}/v1/capabilities`);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `mesh: capabilities fetch failed with status ${response.status} from ${baseUrl}`,
    );
  }
  const raw = (await readJsonWithLimit(response)) as Record<string, unknown>;
  const parsed = NodeCapabilitiesSchema.safeParse(raw);
  if (!parsed.success) {
    const proto = typeof raw.protocol === "string" ? raw.protocol : "unknown";
    throw new Error(
      `mesh: incompatible peer protocol "${proto}", expected "mesh/1"`,
    );
  }
  return parsed.data;
}

/**
 * Null when the peer holds no checkpoint for the session. `token` is the
 * shared secret a peer guarding its export route expects.
 */
export async function fetchCheckpointHttp(
  baseUrl: string,
  sessionId: string,
  options?: { token?: string },
): Promise<SessionCheckpoint | null> {
  const response = await fetchWithTimeout(
    `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/checkpoint`,
    options?.token === undefined
      ? {}
      : { headers: { authorization: `Bearer ${options.token}` } },
  );
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error(
      `mesh http transport: checkpoint fetch failed with status ${response.status}`,
    );
  }
  return SessionCheckpointSchema.parse(await readJsonWithLimit(response));
}

export async function rehydrateCheckpointHttp(
  baseUrl: string,
  checkpoint: SessionCheckpoint,
  proof?: CheckpointPushProof,
  grant?: SignedGrant,
): Promise<Result<void, PublicMeshError>> {
  // The wrapped body is only sent when there is something to put in it, so a
  // node that predates ADR 0017 still receives the shape it understands.
  const requestBody =
    proof === undefined
      ? checkpoint
      : { checkpoint, proof, ...(grant === undefined ? {} : { grant }) };
  const response = await fetchWithTimeout(`${baseUrl}/v1/sessions/rehydrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  if (response.ok) {
    await response.body?.cancel();
    return ok(undefined);
  }

  // The peer's own code travels in the body; keep it so callers can tell a
  // policy refusal from a broken checkpoint.
  const body = (await readJsonWithLimit(response).catch(() => null)) as {
    error?: unknown;
  } | null;
  const parsed = PublicMeshErrorSchema.safeParse(body?.error);
  return err(
    parsed.success
      ? publicError(parsed.data.code as MeshErrorCode, parsed.data.message)
      : publicError(
          MeshErrorCode.Internal,
          `rehydrate failed with status ${response.status}`,
        ),
  );
}

export function createHttpPeerConnection(
  baseUrl: string,
  executionTimeoutMs = DEFAULT_EXECUTION_TIMEOUT_MS,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): PeerConnection {
  if (!Number.isInteger(executionTimeoutMs) || executionTimeoutMs < 1) {
    throw new TypeError("executionTimeoutMs must be a positive integer");
  }
  const connection = new AbortController();

  return {
    execute(envelope, options) {
      return streamExecute(
        baseUrl,
        envelope,
        connection.signal,
        executionTimeoutMs,
        fetchImpl,
        options,
      );
    },
    async close() {
      connection.abort();
    },
  };
}

async function* streamExecute(
  baseUrl: string,
  envelope: Envelope,
  connectionSignal: AbortSignal,
  executionTimeoutMs: number,
  fetchImpl: typeof globalThis.fetch,
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
): AsyncIterable<ExecutionEvent> {
  const timeoutSignal = AbortSignal.timeout(executionTimeoutMs);
  const signal = AbortSignal.any([
    connectionSignal,
    timeoutSignal,
    ...(options?.signal === undefined ? [] : [options.signal]),
  ]);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (options?.resumeFromSequence !== undefined) {
    headers["last-event-id"] = String(options.resumeFromSequence);
  }

  const response = await fetchImpl(`${baseUrl}/v1/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify(envelope),
    signal,
  });

  if (!response.ok || response.body === null) {
    // The peer's own code travels in the body, exactly as on the rehydrate
    // route. Keeping it lets a forwarding node tell a refusal it should route
    // around from a peer that died — discarding it made the two identical.
    const body = (await readJsonWithLimit(response).catch(() => null)) as {
      error?: unknown;
    } | null;
    await response.body?.cancel();
    const parsed = PublicMeshErrorSchema.safeParse(body?.error);
    throw new PeerRefusedError(
      parsed.success
        ? publicError(parsed.data.code as MeshErrorCode, parsed.data.message)
        : publicError(
            MeshErrorCode.Internal,
            `mesh http transport: execute failed with status ${response.status}`,
          ),
      response.status,
    );
  }

  yield* readSseEvents(response.body);
}

async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<ExecutionEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let responseBytes = 0;

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      responseBytes += chunk.value.byteLength;
      if (responseBytes > MAX_SSE_RESPONSE_BYTES) {
        throw new Error("mesh http transport: SSE response exceeds peer byte budget");
      }
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
      if (new TextEncoder().encode(buffer).byteLength > MAX_SSE_BUFFER_BYTES) {
        throw new Error("mesh http transport: SSE frame exceeds peer buffer budget");
      }

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = parseFrame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (event !== null) {
          yield event;
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseFrame(frame: string): ExecutionEvent | null {
  const data = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).replace(/^ /, ""))
    .join("\n");

  if (data === "") {
    return null;
  }
  return ExecutionEventSchema.parse(JSON.parse(data));
}

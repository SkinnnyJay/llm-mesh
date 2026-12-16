import {
  BYTES_PER_KIB,
  err,
  HttpStatus,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
} from "@mesh/domain";
import {
  type CheckpointPushProof,
  type Envelope,
  type ExecutionEvent,
  ExecutionEventSchema,
  type NodeCapabilities,
  NodeCapabilitiesSchema,
  type PeerConnection,
  PeerRefusedError,
  PublicMeshErrorSchema,
  type SessionCheckpoint,
  SessionCheckpointSchema,
  type SignedGrant,
} from "@mesh/protocol";
import { fetchWithTimeout, readJsonWithLimit } from "./bounded-fetch.js";
import { UNKNOWN_NAME } from "./unknown.js";

const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000;

export {
  DEFAULT_CONTROL_PLANE_TIMEOUT_MS,
  fetchWithTimeout,
  MAX_CONTROL_PLANE_RESPONSE_BYTES,
  readJsonWithLimit,
  readResponseBytesWithLimit,
} from "./bounded-fetch.js";

const MAX_SSE_BUFFER_KIB = 256;
const MAX_SSE_BUFFER_BYTES = MAX_SSE_BUFFER_KIB * BYTES_PER_KIB;
const MAX_SSE_RESPONSE_BYTES = BYTES_PER_KIB * BYTES_PER_KIB;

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
    const proto = typeof raw.protocol === "string" ? raw.protocol : UNKNOWN_NAME;
    throw new Error(`mesh: incompatible peer protocol "${proto}", expected "mesh/1"`);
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
    options?.token === undefined ? {} : { headers: { authorization: `Bearer ${options.token}` } },
  );
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === HttpStatus.NotFound) return null;
    throw new Error(`mesh http transport: checkpoint fetch failed with status ${response.status}`);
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

  const body = (await readJsonWithLimit(response).catch(() => null)) as {
    error?: unknown;
  } | null;
  const parsed = PublicMeshErrorSchema.safeParse(body?.error);
  return err(
    parsed.success
      ? publicError(parsed.data.code as MeshErrorCode, parsed.data.message)
      : publicError(MeshErrorCode.Internal, `rehydrate failed with status ${response.status}`),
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

async function* readSseEvents(body: ReadableStream<Uint8Array>): AsyncIterable<ExecutionEvent> {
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

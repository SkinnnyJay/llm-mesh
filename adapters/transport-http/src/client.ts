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
  PublicMeshErrorSchema,
  SessionCheckpointSchema,
  type Envelope,
  type ExecutionEvent,
  type NodeCapabilities,
  type PeerConnection,
  type SessionCheckpoint,
} from "@mesh/protocol";

export async function fetchCapabilities(baseUrl: string): Promise<NodeCapabilities> {
  const response = await fetch(`${baseUrl}/v1/capabilities`);
  if (!response.ok) {
    throw new Error(
      `mesh: capabilities fetch failed with status ${response.status} from ${baseUrl}`,
    );
  }
  const raw = (await response.json()) as Record<string, unknown>;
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
  const response = await fetch(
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
  return SessionCheckpointSchema.parse(await response.json());
}

export async function rehydrateCheckpointHttp(
  baseUrl: string,
  checkpoint: SessionCheckpoint,
): Promise<Result<void, PublicMeshError>> {
  const response = await fetch(`${baseUrl}/v1/sessions/rehydrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(checkpoint),
  });
  if (response.ok) {
    await response.body?.cancel();
    return ok(undefined);
  }

  // The peer's own code travels in the body; keep it so callers can tell a
  // policy refusal from a broken checkpoint.
  const body = (await response.json().catch(() => null)) as {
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

export function createHttpPeerConnection(baseUrl: string): PeerConnection {
  const connection = new AbortController();

  return {
    execute(envelope, options) {
      return streamExecute(baseUrl, envelope, connection.signal, options);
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
  options?: { resumeFromSequence?: number; signal?: AbortSignal },
): AsyncIterable<ExecutionEvent> {
  const signal =
    options?.signal === undefined
      ? connectionSignal
      : AbortSignal.any([connectionSignal, options.signal]);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (options?.resumeFromSequence !== undefined) {
    headers["last-event-id"] = String(options.resumeFromSequence);
  }

  const response = await fetch(`${baseUrl}/v1/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify(envelope),
    signal,
  });

  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error(
      `mesh http transport: execute failed with status ${response.status}`,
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

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");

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

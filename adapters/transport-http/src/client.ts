import {
  ExecutionEventSchema,
  NodeCapabilitiesSchema,
  type Envelope,
  type ExecutionEvent,
  type NodeCapabilities,
  type PeerConnection,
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

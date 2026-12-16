import { BYTES_PER_KIB } from "@mesh/domain";

/** Default wall-clock budget for small, non-streaming peer requests. */
export const DEFAULT_CONTROL_PLANE_TIMEOUT_MS = 10_000;
/** Maximum response size accepted from a non-streaming control-plane route. */
export const MAX_CONTROL_PLANE_RESPONSE_BYTES = BYTES_PER_KIB * BYTES_PER_KIB;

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

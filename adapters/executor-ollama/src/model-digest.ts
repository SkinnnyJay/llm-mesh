import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";

/**
 * Best-effort model digest from Ollama `POST /api/show`.
 * Returns undefined when Ollama is down or the response has no digest —
 * callers must not invent one (claims ≠ facts).
 */
export async function probeOllamaModelDigest(options: {
  baseUrl: string;
  model: string;
  fetch?: typeof globalThis.fetch;
  /** Abort after this many ms. Default 1500. */
  timeoutMs?: number;
}): Promise<string | undefined> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 1_500;
  try {
    const response = await fetchWithTimeout(
      `${baseUrl}/api/show`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: options.model }),
      },
      timeoutMs,
      fetchImpl,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const body = (await readJsonWithLimit(response)) as { digest?: unknown };
    return typeof body.digest === "string" && body.digest.length > 0
      ? body.digest
      : undefined;
  } catch {
    return undefined;
  }
}

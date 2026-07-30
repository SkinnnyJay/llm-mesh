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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: options.model }),
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { digest?: unknown };
    return typeof body.digest === "string" && body.digest.length > 0
      ? body.digest
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

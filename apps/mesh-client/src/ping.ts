import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
import { chat } from "./chat.js";

export const PING_PROMPT = "PING!";
export const PONG_RESPONSE = "PONG!";

export interface PingDetailedResult {
  ok: true;
  text: string;
  rttMs: number;
  nodeId?: string;
}

/** Sends a signed `PING!` to a node and returns the joined token text. */
export async function ping(url: string): Promise<string> {
  return chat({ url, message: PING_PROMPT });
}

/**
 * Measures round-trip latency to a node.
 * Fetches /health for nodeId, then sends a signed PING! chat.
 * rttMs is the total wall-clock time for both calls.
 */
export async function pingDetailed(url: string): Promise<PingDetailedResult> {
  const t0 = Date.now();
  const healthRes = await fetchWithTimeout(`${url}/health`);
  const health = healthRes.ok
    ? ((await readJsonWithLimit(healthRes)) as { nodeId?: string })
    : (await healthRes.body?.cancel(), null);
  const text = await chat({ url, message: PING_PROMPT });
  const rttMs = Date.now() - t0;
  return {
    ok: true,
    text,
    rttMs,
    ...(health?.nodeId !== undefined ? { nodeId: health.nodeId } : {}),
  };
}

import type { AgentSummary, RemoteTargetConfig } from "./types.js";

/** Separates a remote target's name from the agent id it reports. */
export const REMOTE_ID_SEPARATOR = "~";
const REMOTE_TIMEOUT_MS = 5_000;
const MAX_REMOTE_BODY_BYTES = 16 * 1024 * 1024;

export interface RemoteResponse {
  status: number;
  body: unknown;
}

/**
 * Another node's admin API, reached server to server with that node's admin
 * password as a bearer token. The password stays on this server: the browser
 * only ever talks to the console it logged into (ADR 0027).
 */
export interface RemoteTarget {
  readonly name: string;
  agents(): Promise<AgentSummary[]>;
  request(method: string, path: string, body?: unknown): Promise<RemoteResponse>;
}

export function createRemoteTarget(
  config: RemoteTargetConfig,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): RemoteTarget {
  const base = config.url.replace(/\/+$/, "");

  async function request(method: string, path: string, body?: unknown): Promise<RemoteResponse> {
    const response = await fetchImpl(`${base}/admin/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.password}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_REMOTE_BODY_BYTES) {
      await response.body?.cancel();
      throw new Error(`remote ${config.name} answered with too large a body`);
    }
    const text = await response.text();
    if (text.length > MAX_REMOTE_BODY_BYTES) {
      throw new Error(`remote ${config.name} answered with too large a body`);
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: "remote answered with something that is not JSON" };
      }
    }
    return { status: response.status, body: parsed };
  }

  return {
    name: config.name,
    request,
    async agents() {
      const response = await request("GET", "/agents?scope=local");
      if (response.status !== 200 || !Array.isArray(response.body)) {
        throw new Error(`remote ${config.name} answered ${response.status}`);
      }
      return (response.body as AgentSummary[]).map((agent) => ({
        ...agent,
        id: `${config.name}${REMOTE_ID_SEPARATOR}${agent.id}`,
        location: config.name,
        // A remote agent is managed through its own node, not from here.
        managed: false,
      }));
    },
  };
}

/** Splits a namespaced id into its target and the id the target knows it by. */
export function splitRemoteId(id: string): { target: string; agentId: string } | null {
  const at = id.indexOf(REMOTE_ID_SEPARATOR);
  if (at <= 0) return null;
  return { target: id.slice(0, at), agentId: id.slice(at + 1) };
}

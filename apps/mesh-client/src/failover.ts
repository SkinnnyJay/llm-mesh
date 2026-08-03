import {
  PublicMeshErrorSchema,
  SessionCheckpointSchema,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { z } from "zod";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";

const ErrorBodySchema = z.object({ error: PublicMeshErrorSchema }).loose();

/**
 * Reads a node's signed checkpoint for a session, or null when that node does
 * not hold one. This is the blob a client carries to a replacement node.
 * `token` is the shared secret a node guarding its export expects.
 */
export async function fetchCheckpoint(
  url: string,
  sessionId: string,
  options?: { token?: string },
): Promise<SessionCheckpoint | null> {
  const response = await fetchWithTimeout(
    `${trimUrl(url)}/v1/sessions/${encodeURIComponent(sessionId)}/checkpoint`,
    options?.token === undefined
      ? {}
      : { headers: { authorization: `Bearer ${options.token}` } },
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`mesh-client: checkpoint export failed with status ${response.status}`);
  }

  return SessionCheckpointSchema.parse(await readJsonWithLimit(response));
}

/** Installs a signed checkpoint on a node so it can continue the session. */
export async function rehydrate(
  url: string,
  checkpoint: SessionCheckpoint,
): Promise<void> {
  const response = await fetchWithTimeout(`${trimUrl(url)}/v1/sessions/rehydrate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(checkpoint),
  });
  if (response.ok) {
    await response.body?.cancel();
    return;
  }

  const body = ErrorBodySchema.safeParse(await readJsonWithLimit(response).catch(() => null));
  throw new Error(
    body.success
      ? `mesh-client: node rejected the checkpoint: ${body.data.error.code}`
      : `mesh-client: rehydrate failed with status ${response.status}`,
  );
}

function trimUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

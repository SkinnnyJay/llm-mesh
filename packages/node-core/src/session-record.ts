/** Writing a turn to the session store, under the session's tightest policy. */
import type { SessionRecord } from "@mesh/sessions";
import { ok, type PublicMeshError, type Result, type SessionId } from "@mesh/domain";
import {
  MAX_SESSION_HISTORY_BYTES,
  MAX_SESSION_HISTORY_MESSAGES,
  type InProcessNodeOptions,
} from "./types.js";
import type { CheckpointRole } from "@mesh/protocol";

/**
 * A session's digest only ever tightens. A turn signed `sensitivity: private`
 * writes its own digest; a later normal turn leaves the stricter one in place.
 * Otherwise a session opened private and continued as normal would become a
 * normal session on disk, and its own private checkpoint would come back as a
 * digest mismatch. Placement still uses each turn's effective policy.
 */
export function sessionPolicyDigest(
  current: SessionRecord | null,
  turnDigest: string,
  turnIsPrivate: boolean,
): string {
  if (current === null || turnIsPrivate) return turnDigest;
  return current.policyDigest;
}

export async function persistSession(
  sessionId: SessionId,
  current: SessionRecord | null,
  prompt: string,
  assistantText: string,
  policyDigest: string,
  turnIsPrivate: boolean,
  options: InProcessNodeOptions,
): Promise<Result<SessionRecord, PublicMeshError>> {
  const record = {
    sessionId,
    version: (current?.version ?? 0) + 1,
    policyDigest: sessionPolicyDigest(current, policyDigest, turnIsPrivate),
    recentMessages: trimRecentMessages([
      ...(current?.recentMessages ?? []),
      { role: "user" as const, text: prompt },
      { role: "assistant" as const, text: assistantText },
    ]),
    updatedAtMs: options.clock?.() ?? Date.now(),
  } satisfies SessionRecord;
  const saved = await options.sessionStore.put(record, current?.version ?? 0);

  return saved.ok ? ok(record) : saved;
}

export function trimRecentMessages(
  messages: readonly { role: CheckpointRole; text: string }[],
): { role: CheckpointRole; text: string }[] {
  const retained = [...messages];
  let byteLength = retained.reduce(
    (total, message) => total + new TextEncoder().encode(message.text).byteLength,
    0,
  );

  while (
    retained.length > MAX_SESSION_HISTORY_MESSAGES ||
    byteLength > MAX_SESSION_HISTORY_BYTES
  ) {
    const removed = retained.shift();
    if (removed === undefined) break;
    byteLength -= new TextEncoder().encode(removed.text).byteLength;
  }

  return retained;
}

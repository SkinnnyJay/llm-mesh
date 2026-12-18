import {
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
  type SessionId,
} from "@mesh/domain";
import type { CheckpointRole } from "@mesh/protocol";
import type { SessionRecord } from "@mesh/sessions";
import type { AdmittedEnvelope } from "./admission.js";
import {
  type InProcessNodeOptions,
  MAX_SESSION_HISTORY_BYTES,
  MAX_SESSION_HISTORY_MESSAGES,
} from "./types.js";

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

/** What a sender sees when it names a session another sender opened. */
export function sessionOwnerRefusal(): PublicMeshError {
  return publicError(MeshErrorCode.PolicyDeny, "session belongs to another sender");
}

/**
 * What a sender sees when the session was stored before sessions had owners.
 * Nobody can be shown to have opened it, so nobody continues it until an
 * operator records the owner (ADR 0028).
 */
export function unownedSessionRefusal(): PublicMeshError {
  return publicError(MeshErrorCode.PolicyDeny, "session has no recorded owner");
}

export async function persistSession(
  admitted: AdmittedEnvelope,
  current: SessionRecord | null,
  assistantText: string,
  options: InProcessNodeOptions,
): Promise<Result<SessionRecord, PublicMeshError>> {
  const record = {
    sessionId: admitted.sessionId as SessionId,
    version: (current?.version ?? 0) + 1,
    policyDigest: sessionPolicyDigest(
      current,
      admitted.policyDigest,
      admitted.payload.policy.sensitivity === "private",
    ),
    recentMessages: trimRecentMessages([
      ...(current?.recentMessages ?? []),
      { role: "user" as const, text: admitted.payload.prompt },
      { role: "assistant" as const, text: assistantText },
    ]),
    updatedAtMs: options.clock?.() ?? Date.now(),
    ownerNodeId: current?.ownerNodeId ?? admitted.sender,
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

  while (retained.length > MAX_SESSION_HISTORY_MESSAGES || byteLength > MAX_SESSION_HISTORY_BYTES) {
    const removed = retained.shift();
    if (removed === undefined) break;
    byteLength -= new TextEncoder().encode(removed.text).byteLength;
  }

  return retained;
}

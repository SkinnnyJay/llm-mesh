/** Issuing this node's checkpoint, and admitting one offered by a peer. */
import {
  err,
  MeshErrorCode,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
  type SessionId,
} from "@mesh/domain";
import type { SessionRecord } from "@mesh/sessions";
import {
  MESH_PROTOCOL,
  SessionCheckpointSchema,
  SignableCheckpointSchema,
  buildSignableCheckpoint,
  computeCheckpointDigest,
  transcriptContainsSecretLike,
  type ExecutionEvent,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { signCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { bytesToHex } from "./hex.js";
import { loggerFor } from "./logger.js";
import { touchSession, type SessionCache } from "./session-cache.js";
import type { InProcessNodeOptions } from "./types.js";

export async function issueCheckpoint(
  requestId: string,
  sequence: number,
  record: SessionRecord,
  options: InProcessNodeOptions,
  session: SessionCache,
): Promise<ExecutionEvent> {
  // Expired ids are rejected by admission anyway, so dropping them keeps the
  // travelling replay memory bounded for long-lived sessions.
  const now = options.clock?.() ?? Date.now();
  const consumedMessages = session.consumed.filter(
    (consumed) => consumed.expiresAtMs >= now,
  );

  let checkpointInput = {
    protocol: MESH_PROTOCOL,
    sessionId: record.sessionId,
    version: record.version,
    policyDigest: record.policyDigest,
    recentMessages: [...record.recentMessages],
    consumedMessages,
    updatedAtMs: record.updatedAtMs,
    issuerNodeId: await options.identity.getNodeId(),
    issuerPublicKey: bytesToHex(await options.identity.getPublicKey()),
  };

  while (
    !SignableCheckpointSchema.safeParse(checkpointInput).success &&
    checkpointInput.consumedMessages.length > 0
  ) {
    checkpointInput = {
      ...checkpointInput,
      consumedMessages: checkpointInput.consumedMessages.slice(1),
    };
  }

  const checkpoint = await signCheckpoint(
    options.identity,
    SignableCheckpointSchema.parse(checkpointInput),
  );
  session.checkpoint = checkpoint;

  return {
    requestId,
    sequence,
    type: "checkpoint",
    checkpointDigest: await computeCheckpointDigest(
      buildSignableCheckpoint(checkpoint),
    ),
    createdAtMs: record.updatedAtMs,
  };
}

export async function rehydrateCheckpoint(
  candidate: SessionCheckpoint,
  options: InProcessNodeOptions,
  sessions: Map<string, SessionCache>,
  maxCachedSessions: number,
): Promise<Result<void, PublicMeshError>> {
  const parsed = SessionCheckpointSchema.safeParse(candidate);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, "invalid checkpoint"));
  }

  const checkpoint = parsed.data;
  const verified = await verifyCheckpoint(checkpoint);
  if (!verified) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid checkpoint signature"),
    );
  }

  // Invariant 3, on the other door. A denied sender was refused execution but
  // could still install a transcript here and seed this node's replay memory
  // from its own `consumedMessages` — which is the more valuable of the two
  // for a stolen key, not the lesser. The deny list has to cover both or it is
  // not the cutoff its own documentation claims.
  if (options.deniedSenders?.includes(checkpoint.issuerNodeId) === true) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "checkpoint issuer denied by local policy"),
    );
  }

  const allowedIssuers = options.allowedCheckpointIssuers ?? [];
  if (allowedIssuers.length > 0 && !allowedIssuers.includes(checkpoint.issuerNodeId)) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "checkpoint issuer not allowed"),
    );
  }

  const sessionId = checkpoint.sessionId as SessionId;
  const current = await options.sessionStore.get(sessionId);
  if (current !== null && current.policyDigest !== checkpoint.policyDigest) {
    return err(
      publicError(MeshErrorCode.PolicyDeny, "checkpoint policy digest mismatch"),
    );
  }

  // A checkpoint that is not newer than local state would roll the session
  // back, so accept it as a no-op instead.
  if (current !== null && current.version >= checkpoint.version) {
    return ok(undefined);
  }

  const saved = await options.sessionStore.put(
    {
      sessionId,
      version: checkpoint.version,
      policyDigest: checkpoint.policyDigest,
      recentMessages: checkpoint.recentMessages,
      updatedAtMs: checkpoint.updatedAtMs,
    },
    current?.version ?? 0,
  );
  if (!saved.ok) {
    return saved;
  }

  // Adopt the issuer's replay memory, so envelopes already acknowledged on the
  // dead node are refused here instead of being executed a second time.
  for (const consumed of checkpoint.consumedMessages) {
    await options.replayMemory.remember(
      consumed.sender,
      consumed.messageId,
      consumed.expiresAtMs,
      options.clock?.() ?? Date.now(),
    );
  }
  const session = touchSession(sessions, sessionId, maxCachedSessions);
  session.consumed = [...checkpoint.consumedMessages];
  session.checkpoint = checkpoint;
  if (transcriptContainsSecretLike(checkpoint.recentMessages)) {
    session.ownedHandOverOnly = true;
  }
  loggerFor(options).info({
    event: "checkpoint.rehydrated",
    sessionId,
    version: checkpoint.version,
    issuerNodeId: checkpoint.issuerNodeId,
  });
  return ok(undefined);
}

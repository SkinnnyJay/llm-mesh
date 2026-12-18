import {
  err,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
  type SessionId,
} from "@mesh/domain";
import {
  buildSignableCheckpoint,
  type CheckpointPushProof,
  computeCheckpointDigest,
  ENVELOPE_CLOCK_SKEW_MS,
  type ExecutionEvent,
  MAX_ENVELOPE_LIFETIME_MS,
  MESH_PROTOCOL,
  type SessionCheckpoint,
  SessionCheckpointSchema,
  SignableCheckpointSchema,
  type SignedGrant,
  transcriptContainsSecretLike,
} from "@mesh/protocol";
import type { SessionRecord } from "@mesh/sessions";
import { signCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { bytesToHex } from "./hex.js";
import { loggerFor } from "./logger.js";
import { refusePush } from "./push-proof.js";
import { ReplayMemoryFullError, replayFullRefusal } from "./replay-memory.js";
import { type SessionCache, touchSession } from "./session-cache.js";
import { sessionOwnerRefusal } from "./session-record.js";
import type { InProcessNodeOptions } from "./types.js";

export async function issueCheckpoint(
  requestId: string,
  sequence: number,
  record: SessionRecord,
  options: InProcessNodeOptions,
  session: SessionCache,
): Promise<ExecutionEvent> {
  const now = options.clock?.() ?? Date.now();
  const consumedMessages = session.consumed.filter((consumed) => consumed.expiresAtMs >= now);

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
    ...(record.ownerNodeId === undefined ? {} : { ownerNodeId: record.ownerNodeId }),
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
    checkpointDigest: await computeCheckpointDigest(buildSignableCheckpoint(checkpoint)),
    createdAtMs: record.updatedAtMs,
  };
}

function refuseIssuer(issuerNodeId: string, options: InProcessNodeOptions): PublicMeshError | null {
  // The deny list covers checkpoint install as well as execution: an installed
  // transcript seeds this node's replay memory from its `consumedMessages`.
  if (options.deniedSenders?.includes(issuerNodeId) === true) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint issuer denied by local policy");
  }

  const allowedIssuers = options.allowedCheckpointIssuers ?? [];
  if (allowedIssuers.length > 0 && !allowedIssuers.includes(issuerNodeId)) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint issuer not allowed");
  }
  return null;
}

/** A checkpoint may not change a stored session's policy digest or owner. */
function refuseConflict(
  current: SessionRecord | null,
  checkpoint: SessionCheckpoint,
): PublicMeshError | null {
  if (current === null) return null;
  if (current.policyDigest !== checkpoint.policyDigest) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint policy digest mismatch");
  }
  // An ownerless checkpoint is as foreign as one naming another owner: it must
  // not replace an owned session's transcript. The reverse (a checkpoint that
  // names the owner of a legacy unowned session) is the adopt path, ADR 0028.
  if (current.ownerNodeId !== undefined && current.ownerNodeId !== checkpoint.ownerNodeId) {
    return sessionOwnerRefusal();
  }
  return null;
}

async function adoptReplayMemory(
  checkpoint: SessionCheckpoint,
  options: InProcessNodeOptions,
): Promise<PublicMeshError | null> {
  // Adopt the issuer's replay memory, so envelopes already acknowledged on the
  // dead node are refused here instead of being executed a second time. No
  // admissible envelope outlives the cap (ADR 0024), so an expiry past it can
  // only be a bad issuer, and replay memory never shortens an entry.
  const adoptedAtMs = options.clock?.() ?? Date.now();
  const latestExpiryMs = adoptedAtMs + ENVELOPE_CLOCK_SKEW_MS + MAX_ENVELOPE_LIFETIME_MS;
  try {
    for (const consumed of checkpoint.consumedMessages) {
      await options.replayMemory.remember(
        consumed.sender,
        consumed.messageId,
        Math.min(consumed.expiresAtMs, latestExpiryMs),
        adoptedAtMs,
      );
    }
  } catch (error) {
    if (!(error instanceof ReplayMemoryFullError)) throw error;
    return replayFullRefusal();
  }
  return null;
}

const MAX_NAMED_FIELDS = 5;
const MAX_FIELD_NAME_CHARS = 40;

type CheckpointParseError = Extract<
  ReturnType<typeof SessionCheckpointSchema.safeParse>,
  { success: false }
>["error"];

/**
 * A checkpoint from a newer node carries fields this node's strict schema does
 * not know. Naming them tells an operator the cause is a version mismatch
 * (upgrade this node) and not a corrupt checkpoint. Field names come from the
 * schema's own issue, never from the checkpoint's values.
 */
function invalidCheckpointMessage(error: CheckpointParseError): string {
  const unknown = error.issues
    .flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : []))
    .slice(0, MAX_NAMED_FIELDS)
    .map((key) => key.slice(0, MAX_FIELD_NAME_CHARS));
  if (unknown.length === 0) return "invalid checkpoint";
  return `invalid checkpoint: unrecognized field ${unknown.join(", ")} (issued by a newer node; upgrade this node)`;
}

export async function rehydrateCheckpoint(
  candidate: SessionCheckpoint,
  options: InProcessNodeOptions,
  sessions: Map<string, SessionCache>,
  maxCachedSessions: number,
  proof?: CheckpointPushProof,
  grant?: SignedGrant,
): Promise<Result<void, PublicMeshError>> {
  const parsed = SessionCheckpointSchema.safeParse(candidate);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, invalidCheckpointMessage(parsed.error)));
  }

  const checkpoint = parsed.data;
  const verified = await verifyCheckpoint(checkpoint);
  if (!verified) {
    return err(publicError(MeshErrorCode.InvalidSignature, "invalid checkpoint signature"));
  }

  const pushRefusal = await refusePush(
    checkpoint,
    proof,
    grant,
    options,
    options.clock?.() ?? Date.now(),
  );
  if (pushRefusal !== null) return err(pushRefusal);

  const issuerRefusal = refuseIssuer(checkpoint.issuerNodeId, options);
  if (issuerRefusal !== null) return err(issuerRefusal);

  const sessionId = checkpoint.sessionId as SessionId;
  const current = await options.sessionStore.get(sessionId);
  const conflict = refuseConflict(current, checkpoint);
  if (conflict !== null) return err(conflict);
  const ownerNodeId = checkpoint.ownerNodeId ?? current?.ownerNodeId;

  if (current !== null && current.version >= checkpoint.version) {
    return ok(undefined);
  }

  const unadopted = await adoptReplayMemory(checkpoint, options);
  if (unadopted !== null) return err(unadopted);

  const saved = await options.sessionStore.put(
    {
      sessionId,
      version: checkpoint.version,
      policyDigest: checkpoint.policyDigest,
      recentMessages: checkpoint.recentMessages,
      updatedAtMs: checkpoint.updatedAtMs,
      ...(ownerNodeId === undefined ? {} : { ownerNodeId }),
    },
    current?.version ?? 0,
  );
  if (!saved.ok) {
    return saved;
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

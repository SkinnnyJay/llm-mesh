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
  CHECKPOINT_PUSH_REPLAY_SENDER,
  ENVELOPE_CLOCK_SKEW_MS,
  MAX_ENVELOPE_LIFETIME_MS,
  MAX_GRANT_TTL_MS,
  MESH_PROTOCOL,
  SessionCheckpointSchema,
  SignableCheckpointSchema,
  buildSignableCheckpoint,
  buildSignableCheckpointPushProof,
  buildSignableGrant,
  canonicalCheckpointPushProofBytes,
  canonicalGrantBytes,
  checkpointDigestHex,
  computeCheckpointDigest,
  transcriptContainsSecretLike,
  type CheckpointPushProof,
  type SignedGrant,
  type ExecutionEvent,
  type SessionCheckpoint,
} from "@mesh/protocol";
import { deriveNodeIdFromPublicKey, verifyEd25519 } from "@mesh/identity";
import { signCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { bytesToHex, hexToBytes } from "./hex.js";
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

/**
 * Why this delivery may not be honoured, or null when it may.
 *
 * Separate from `verifyCheckpoint`, which answers who *wrote* the record. A
 * signed document can be copied, and on a session this node has never seen
 * nothing else stands between a copied one and being adopted whole — including
 * its `consumedMessages`, which would pre-consume message ids and suppress the
 * legitimate traffic carrying them. See ADR 0017.
 */
async function refusePush(
  checkpoint: SessionCheckpoint,
  proof: CheckpointPushProof | undefined,
  grant: SignedGrant | undefined,
  options: InProcessNodeOptions,
  now: number,
): Promise<PublicMeshError | null> {
  const trustedRoots = options.trustedGrantRoots ?? [];

  // The `checkpointPush` scope is read only where an operator has gated this
  // route with `requireCheckpointProof`. Turning grants on is a decision about
  // *execution*, and letting it silently start refusing checkpoint handovers
  // would break failover for every fleet that enabled grants without also
  // issuing a grant to each gateway — a control changing a path the operator
  // did not touch. The two are enabled together instead.
  const gatesPush = trustedRoots.length > 0 && options.requireCheckpointProof === true;
  // `null` as well as `undefined`: this is a package-public entry point on the
  // one route reachable without authentication, and the same discipline
  // `verifyEd25519` states applies — a caller here expects a decision, never a
  // thrown TypeError. The transport schema refuses `null` before this, which
  // is exactly why relying on that alone would be relying on someone else's
  // door being shut.
  if (proof === undefined || proof === null) {
    return options.requireCheckpointProof === true
      ? publicError(MeshErrorCode.PolicyDeny, "checkpoint push requires a proof")
      : null;
  }
  if (typeof proof !== "object") {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push proof");
  }

  // A proof that is present is always checked, configured or not: presenting a
  // bad one is worse than presenting none.
  if (proof.sessionId !== checkpoint.sessionId) {
    return publicError(MeshErrorCode.PolicyDeny, "push proof names another session");
  }
  if (proof.checkpointDigest !== (await checkpointDigestHex(checkpoint))) {
    return publicError(MeshErrorCode.PolicyDeny, "push proof does not cover this checkpoint");
  }
  if (now >= proof.expiresAtMs || now < proof.issuedAtMs - PROOF_CLOCK_SKEW_MS) {
    return publicError(MeshErrorCode.Expired, "push proof expired");
  }

  const pusherKey = hexToBytes(proof.pusherPublicKey);
  const signature = hexToBytes(proof.signature);
  if (pusherKey === null || signature === null) {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push proof signature");
  }
  const verified = await verifyEd25519(
    pusherKey,
    canonicalCheckpointPushProofBytes(buildSignableCheckpointPushProof(proof)),
    signature,
  );
  if (!verified) {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push proof signature");
  }

  // The deliverer is a principal in its own right, and an operator's deny has
  // to reach it: the issuer allowlist only ever described the author.
  const pusherNodeId = await deriveNodeIdFromPublicKey(pusherKey);
  if (options.deniedSenders?.includes(pusherNodeId) === true) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint pusher denied by local policy");
  }

  if (gatesPush) {
    const refusal = await refuseGrantForPush(grant, proof.pusherPublicKey, trustedRoots, now);
    if (refusal !== null) return refusal;
  }

  // Consumed through the replay memory this node already keeps, so a proof
  // works exactly once and nothing new has to be bounded or expired. The claim
  // is atomic, so two pushes of one proof arriving together cannot both win.
  const claimed = await options.replayMemory.remember(
    CHECKPOINT_PUSH_REPLAY_SENDER,
    proof.nonce,
    proof.expiresAtMs,
    now,
  );
  if (!claimed) {
    return publicError(MeshErrorCode.Replay, "push proof already used");
  }
  return null;
}

/** Same window admission allows a grant, and for the same clock-skew reason. */
const PROOF_CLOCK_SKEW_MS = 60_000;

/**
 * Whether a grant authorises this pusher to install session state here.
 *
 * Deliberately narrower than the grant admission does for execution: a
 * principal allowed to run work is not thereby allowed to hand a node a
 * transcript, so `checkpointPush` has to say so.
 */
async function refuseGrantForPush(
  grant: SignedGrant | undefined,
  pusherPublicKey: string,
  trustedRoots: readonly string[],
  now: number,
): Promise<PublicMeshError | null> {
  if (grant === undefined || grant === null) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint push requires a grant");
  }
  if (!trustedRoots.includes(grant.issuerPublicKey)) {
    return publicError(MeshErrorCode.PolicyDeny, "push grant issuer is not a trusted root");
  }
  // The pairing that makes this safe: the proof already showed the pusher holds
  // this key, so a grant lifted from another node cannot be presented here.
  if (grant.subjectPublicKey !== pusherPublicKey) {
    return publicError(MeshErrorCode.PolicyDeny, "push grant subject is not the pusher");
  }
  if (grant.expiresAtMs - grant.issuedAtMs > MAX_GRANT_TTL_MS) {
    return publicError(MeshErrorCode.PolicyDeny, "push grant lifetime exceeds the maximum");
  }
  if (now >= grant.expiresAtMs) {
    return publicError(MeshErrorCode.Expired, "push grant expired");
  }
  if (!grant.scopes.checkpointPush) {
    return publicError(MeshErrorCode.PolicyDeny, "grant does not allow checkpoint push");
  }

  const issuerKey = hexToBytes(grant.issuerPublicKey);
  const signature = hexToBytes(grant.signature);
  if (issuerKey === null || signature === null) {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push grant signature");
  }
  const verified = await verifyEd25519(
    issuerKey,
    canonicalGrantBytes(buildSignableGrant(grant)),
    signature,
  );
  return verified
    ? null
    : publicError(MeshErrorCode.PolicyDeny, "invalid push grant signature");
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
    return err(publicError(MeshErrorCode.SchemaInvalid, "invalid checkpoint"));
  }

  const checkpoint = parsed.data;
  const verified = await verifyCheckpoint(checkpoint);
  if (!verified) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid checkpoint signature"),
    );
  }

  const pushRefusal = await refusePush(
    checkpoint,
    proof,
    grant,
    options,
    options.clock?.() ?? Date.now(),
  );
  if (pushRefusal !== null) return err(pushRefusal);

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
  // dead node are refused here instead of being executed a second time. No
  // admissible envelope outlives the cap (ADR 0024), so an expiry past it can
  // only be a bad issuer, and replay memory never shortens an entry.
  const adoptedAtMs = options.clock?.() ?? Date.now();
  const latestExpiryMs = adoptedAtMs + ENVELOPE_CLOCK_SKEW_MS + MAX_ENVELOPE_LIFETIME_MS;
  for (const consumed of checkpoint.consumedMessages) {
    await options.replayMemory.remember(
      consumed.sender,
      consumed.messageId,
      Math.min(consumed.expiresAtMs, latestExpiryMs),
      adoptedAtMs,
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

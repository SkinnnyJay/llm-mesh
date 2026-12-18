import { MeshErrorCode, MS_PER_MINUTE, type PublicMeshError, publicError } from "@mesh/domain";
import { deriveNodeIdFromPublicKey, verifyEd25519 } from "@mesh/identity";
import {
  buildSignableCheckpointPushProof,
  buildSignableGrant,
  CHECKPOINT_PUSH_REPLAY_SENDER,
  type CheckpointPushProof,
  canonicalCheckpointPushProofBytes,
  canonicalGrantBytes,
  checkpointDigestHex,
  MAX_GRANT_TTL_MS,
  type SessionCheckpoint,
  type SignedGrant,
} from "@mesh/protocol";
import { hexToBytes } from "./hex.js";
import { ReplayMemoryFullError, replayFullRefusal } from "./replay-memory.js";
import type { InProcessNodeOptions } from "./types.js";

function grantClaimRefusal(
  grant: SignedGrant,
  pusherPublicKey: string,
  trustedRoots: readonly string[],
  now: number,
): PublicMeshError | null {
  if (!trustedRoots.includes(grant.issuerPublicKey)) {
    return publicError(MeshErrorCode.PolicyDeny, "push grant issuer is not a trusted root");
  }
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

  return null;
}

async function refuseGrantForPush(
  grant: SignedGrant | undefined,
  pusherPublicKey: string,
  trustedRoots: readonly string[],
  now: number,
): Promise<PublicMeshError | null> {
  if (grant === undefined || grant === null) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint push requires a grant");
  }
  const refusal = grantClaimRefusal(grant, pusherPublicKey, trustedRoots, now);
  if (refusal !== null) return refusal;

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
  return verified ? null : publicError(MeshErrorCode.PolicyDeny, "invalid push grant signature");
}

const PROOF_CLOCK_SKEW_MS = MS_PER_MINUTE;

/** Whether the proof is about this checkpoint and still current. */
async function proofBindingRefusal(
  proof: CheckpointPushProof,
  checkpoint: SessionCheckpoint,
  now: number,
): Promise<PublicMeshError | null> {
  if (typeof proof !== "object") {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push proof");
  }

  if (proof.sessionId !== checkpoint.sessionId) {
    return publicError(MeshErrorCode.PolicyDeny, "push proof names another session");
  }
  if (proof.checkpointDigest !== (await checkpointDigestHex(checkpoint))) {
    return publicError(MeshErrorCode.PolicyDeny, "push proof does not cover this checkpoint");
  }
  if (now >= proof.expiresAtMs || now < proof.issuedAtMs - PROOF_CLOCK_SKEW_MS) {
    return publicError(MeshErrorCode.Expired, "push proof expired");
  }
  return null;
}

/** The pusher's verified public key bytes, or null when the signature does not hold. */
async function verifiedPusherKey(proof: CheckpointPushProof): Promise<Uint8Array | null> {
  const pusherKey = hexToBytes(proof.pusherPublicKey);
  const signature = hexToBytes(proof.signature);
  if (pusherKey === null || signature === null) return null;
  const verified = await verifyEd25519(
    pusherKey,
    canonicalCheckpointPushProofBytes(buildSignableCheckpointPushProof(proof)),
    signature,
  );
  return verified ? pusherKey : null;
}

/**
 * Consumes the proof through the replay memory this node already keeps, so a
 * proof works exactly once and nothing new has to be bounded or expired. The
 * claim is atomic, so two pushes of one proof arriving together cannot both win.
 */
async function claimProof(
  proof: CheckpointPushProof,
  options: InProcessNodeOptions,
  now: number,
): Promise<PublicMeshError | null> {
  try {
    const claimed = await options.replayMemory.remember(
      CHECKPOINT_PUSH_REPLAY_SENDER,
      proof.nonce,
      proof.expiresAtMs,
      now,
    );
    return claimed ? null : publicError(MeshErrorCode.Replay, "push proof already used");
  } catch (error) {
    if (!(error instanceof ReplayMemoryFullError)) throw error;
    return replayFullRefusal();
  }
}

export async function refusePush(
  checkpoint: SessionCheckpoint,
  proof: CheckpointPushProof | undefined,
  grant: SignedGrant | undefined,
  options: InProcessNodeOptions,
  now: number,
): Promise<PublicMeshError | null> {
  const trustedRoots = options.trustedGrantRoots ?? [];

  // The `checkpointPush` scope applies only when `requireCheckpointProof` is also
  // set: enabling grants for execution must not by itself refuse checkpoint
  // handovers and break failover.
  const gatesPush = trustedRoots.length > 0 && options.requireCheckpointProof === true;
  if (proof === undefined || proof === null) {
    return options.requireCheckpointProof === true
      ? publicError(MeshErrorCode.PolicyDeny, "checkpoint push requires a proof")
      : null;
  }
  const binding = await proofBindingRefusal(proof, checkpoint, now);
  if (binding !== null) return binding;

  const pusherKey = await verifiedPusherKey(proof);
  if (pusherKey === null) {
    return publicError(MeshErrorCode.PolicyDeny, "invalid push proof signature");
  }

  const pusherNodeId = await deriveNodeIdFromPublicKey(pusherKey);
  if (options.deniedSenders?.includes(pusherNodeId) === true) {
    return publicError(MeshErrorCode.PolicyDeny, "checkpoint pusher denied by local policy");
  }

  if (gatesPush) {
    const refusal = await refuseGrantForPush(grant, proof.pusherPublicKey, trustedRoots, now);
    if (refusal !== null) return refusal;
  }

  return claimProof(proof, options, now);
}

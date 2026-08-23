import {
  deriveNodeIdFromPublicKey,
  verifyEd25519,
  type IdentityProvider,
} from "@mesh/identity";
import {
  CHECKPOINT_PUSH_PROOF_TTL_MS,
  MESH_PROTOCOL,
  buildSignableCheckpoint,
  canonicalCheckpointBytes,
  canonicalCheckpointPushProofBytes,
  checkpointDigestHex,
  type CheckpointPushProof,
  type SignableCheckpointPushProof,
  type SessionCheckpoint,
  type SignableCheckpoint,
} from "@mesh/protocol";
import { bytesToHex, hexToBytes } from "./hex.js";

export async function signCheckpoint(
  identity: IdentityProvider,
  checkpoint: SignableCheckpoint,
): Promise<SessionCheckpoint> {
  const signature = await identity.sign(canonicalCheckpointBytes(checkpoint));

  return { ...checkpoint, signature: bytesToHex(signature) };
}

/**
 * Signs "I am handing you this checkpoint, now" with the pusher's own key.
 * Distinct from the checkpoint's signature, which says who wrote it — a
 * gateway pushes a checkpoint it fetched from a third node, so requiring the
 * two to be the same key would break failover (ADR 0017).
 */
export async function signCheckpointPushProof(
  identity: IdentityProvider,
  checkpoint: SessionCheckpoint,
  options: { nonce: string; now?: number; ttlMs?: number },
): Promise<CheckpointPushProof> {
  const issuedAtMs = options.now ?? Date.now();
  const signable: SignableCheckpointPushProof = {
    protocol: MESH_PROTOCOL,
    type: "checkpoint-push",
    sessionId: checkpoint.sessionId,
    checkpointDigest: await checkpointDigestHex(checkpoint),
    pusherPublicKey: bytesToHex(await identity.getPublicKey()),
    nonce: options.nonce,
    issuedAtMs,
    expiresAtMs: issuedAtMs + (options.ttlMs ?? CHECKPOINT_PUSH_PROOF_TTL_MS),
  };
  const signature = await identity.sign(
    canonicalCheckpointPushProofBytes(signable),
  );
  return { ...signable, signature: bytesToHex(signature) };
}

/**
 * Checks a checkpoint's issuer binding and signature. Takes no identity: the
 * issuer is a peer by definition, so the local key is never the right one.
 */
export async function verifyCheckpoint(
  checkpoint: SessionCheckpoint,
): Promise<boolean> {
  const publicKey = hexToBytes(checkpoint.issuerPublicKey);
  const signature = hexToBytes(checkpoint.signature);
  if (publicKey === null || signature === null) {
    return false;
  }

  const issuerNodeId = await deriveNodeIdFromPublicKey(publicKey);
  if (issuerNodeId !== checkpoint.issuerNodeId) {
    return false;
  }

  return verifyEd25519(
    publicKey,
    canonicalCheckpointBytes(buildSignableCheckpoint(checkpoint)),
    signature,
  );
}

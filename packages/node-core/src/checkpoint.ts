import {
  deriveNodeIdFromPublicKey,
  verifyEd25519,
  type IdentityProvider,
} from "@mesh/identity";
import {
  buildSignableCheckpoint,
  canonicalCheckpointBytes,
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

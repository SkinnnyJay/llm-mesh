import {
  deriveNodeIdFromPublicKey,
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

export async function verifyCheckpoint(
  identity: IdentityProvider,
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

  return identity.verify(
    publicKey,
    canonicalCheckpointBytes(buildSignableCheckpoint(checkpoint)),
    signature,
  );
}

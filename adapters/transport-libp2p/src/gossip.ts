import { deriveNodeIdFromPublicKey, type IdentityProvider } from "@mesh/identity";
import {
  err,
  MeshErrorCode,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import { canonicalBytes } from "@mesh/protocol";
import { z } from "zod";

/** GossipSub topic for mesh capability advertisements. Not for prompts. */
export const GOSSIP_CAPABILITIES_TOPIC = "mesh/1/capabilities";

const SignableCapabilityRecordSchema = z.object({
  protocol: z.literal("mesh/1"),
  nodeId: z.string().min(1),
  peerId: z.string().min(1),
  executors: z.array(z.string()),
  trustProfile: z.string().min(1),
  issuedAtMs: z.number().int(),
  expiresAtMs: z.number().int(),
  publicKeyHex: z.string().regex(/^[0-9a-f]+$/),
});

export type SignableCapabilityRecord = z.infer<typeof SignableCapabilityRecordSchema>;

export const CapabilityRecordSchema = SignableCapabilityRecordSchema.extend({
  signatureHex: z.string().regex(/^[0-9a-f]+$/),
});

export type CapabilityRecord = z.infer<typeof CapabilityRecordSchema>;

const encoder = new TextEncoder();

/** Signs the canonical (JCS) bytes of the signable fields with the given identity. */
export async function signCapabilityRecord(
  signable: SignableCapabilityRecord,
  identity: IdentityProvider,
): Promise<CapabilityRecord> {
  const signatureBytes = await identity.sign(canonicalBytes(signable));
  return { ...signable, signatureHex: Buffer.from(signatureBytes).toString("hex") };
}

/**
 * Verifies the expiry, node id binding, and signature of a capability record.
 * Returns the record on success; err on expired, mislabelled, tampered, or
 * malformed.
 */
export async function verifyCapabilityRecord(
  record: CapabilityRecord,
  nowMs: number = Date.now(),
): Promise<Result<CapabilityRecord, PublicMeshError>> {
  if (nowMs >= record.expiresAtMs) {
    return err(publicError(MeshErrorCode.Expired, "capability record has expired"));
  }

  const { signatureHex, ...signable } = record;
  const message = canonicalBytes(signable);
  const publicKeyBytes = Buffer.from(record.publicKeyHex, "hex");
  const signatureBytes = Buffer.from(signatureHex, "hex");

  // The node id is a claim until it is re-derived from the key that signed —
  // the same binding node profiles and checkpoints require.
  if ((await deriveNodeIdFromPublicKey(publicKeyBytes)) !== record.nodeId) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "nodeId does not match publicKey"),
    );
  }

  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey("raw", publicKeyBytes, "Ed25519", false, ["verify"]);
    valid = await crypto.subtle.verify("Ed25519", key, signatureBytes, message);
  } catch {
    return err(publicError(MeshErrorCode.InvalidSignature, "signature verification failed"));
  }

  if (!valid) {
    return err(publicError(MeshErrorCode.InvalidSignature, "invalid capability record signature"));
  }

  return ok(record);
}

/** Serialises a capability record to bytes for GossipSub publish. */
export function encodeCapabilityRecord(record: CapabilityRecord): Uint8Array {
  return encoder.encode(JSON.stringify(record));
}

/** Parses and verifies a raw GossipSub message payload. Returns null on any failure. */
export async function decodeAndVerifyCapabilityRecord(
  data: Uint8Array,
  nowMs?: number,
): Promise<CapabilityRecord | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return null;
  }

  const schema = CapabilityRecordSchema.safeParse(parsed);
  if (!schema.success) {
    return null;
  }

  const result = await verifyCapabilityRecord(schema.data, nowMs);
  return result.ok ? result.value : null;
}

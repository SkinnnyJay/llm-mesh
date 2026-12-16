import {
  BYTES_PER_KIB,
  err,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
} from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider, verifyEd25519 } from "@mesh/identity";
import {
  canonicalBytes,
  MAX_ADVERTISED_EXECUTORS,
  MAX_EXECUTOR_NAME_CHARS,
  NonEmptyStringSchema,
  ProtocolSchema,
  SignatureHexSchema,
  TimestampMsSchema,
  TrustProfileSchema,
} from "@mesh/protocol";
import { z } from "zod";
import { peerIdFromPublicKeyBytes } from "./peer-ids.js";

const MAX_PEER_ID_CHARS = 128;

/** GossipSub topic for mesh capability advertisements. Not for prompts. */
export const GOSSIP_CAPABILITIES_TOPIC = "mesh/1/capabilities";

/** Capability records are small control-plane claims, never bulk data. */
const MAX_CAPABILITY_GOSSIP_KIB = 8;
export const MAX_CAPABILITY_GOSSIP_BYTES = MAX_CAPABILITY_GOSSIP_KIB * BYTES_PER_KIB;
const MAX_IN_FLIGHT_CAPABILITY_VERIFICATIONS = 16;

/** Minimal GossipSub surface used to subscribe to signed capability records. */
export interface CapabilityGossipPubSub {
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  addEventListener(event: string, listener: (event: CustomEvent) => void): void;
  removeEventListener(event: string, listener: (event: CustomEvent) => void): void;
}

const capabilityRecordFields = {
  protocol: ProtocolSchema,
  nodeId: NonEmptyStringSchema,
  peerId: z.string().min(1).max(MAX_PEER_ID_CHARS),
  executors: z
    .array(z.string().min(1).max(MAX_EXECUTOR_NAME_CHARS))
    .min(1)
    .max(MAX_ADVERTISED_EXECUTORS),
  trustProfile: TrustProfileSchema,
  issuedAtMs: TimestampMsSchema,
  expiresAtMs: TimestampMsSchema,
  publicKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
} as const;

const livesForwards = (record: { issuedAtMs: number; expiresAtMs: number }): boolean =>
  record.expiresAtMs > record.issuedAtMs;

const SignableCapabilityRecordSchema = z
  .object(capabilityRecordFields)
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export type SignableCapabilityRecord = z.infer<typeof SignableCapabilityRecordSchema>;

export const CapabilityRecordSchema = z
  .object({
    ...capabilityRecordFields,
    signatureHex: SignatureHexSchema,
  })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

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

  if ((await deriveNodeIdFromPublicKey(publicKeyBytes)) !== record.nodeId) {
    return err(publicError(MeshErrorCode.InvalidSignature, "nodeId does not match publicKey"));
  }

  // The peerId is the name a reader dials. Binding only the nodeId would let a
  // signer bind its own name honestly while pointing traffic for it at another
  // peer — a signed misdirection. ADR 0002 derives both from the same key.
  let derivedPeerId: string;
  try {
    derivedPeerId = peerIdFromPublicKeyBytes(publicKeyBytes);
  } catch {
    return err(publicError(MeshErrorCode.InvalidSignature, "publicKey is not a usable peer key"));
  }
  if (derivedPeerId !== record.peerId) {
    return err(publicError(MeshErrorCode.InvalidSignature, "peerId does not match publicKey"));
  }

  if (!(await verifyEd25519(publicKeyBytes, message, signatureBytes))) {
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

/**
 * Subscribes to capability announcements with bounded verification work.
 * Gossip data is untrusted: a burst must not schedule unlimited JSON parsing
 * or signature checks, and stopping a subscription prevents late callbacks.
 */
export function subscribeCapabilityRecords(
  pubsub: CapabilityGossipPubSub,
  onRecord: (record: CapabilityRecord) => void,
  decode: typeof decodeAndVerifyCapabilityRecord = decodeAndVerifyCapabilityRecord,
): () => void {
  let stopped = false;
  let pendingVerifications = 0;

  const handler = (event: CustomEvent<{ topic: string; data: Uint8Array }>): void => {
    if (
      stopped ||
      event.detail.topic !== GOSSIP_CAPABILITIES_TOPIC ||
      event.detail.data.byteLength > MAX_CAPABILITY_GOSSIP_BYTES ||
      pendingVerifications >= MAX_IN_FLIGHT_CAPABILITY_VERIFICATIONS
    ) {
      return;
    }

    pendingVerifications += 1;
    void decode(event.detail.data)
      .then((record) => {
        if (!stopped && record !== null) onRecord(record);
      })
      .catch(() => {
        // Bad gossip must not cause an unhandled rejection.
      })
      .finally(() => {
        pendingVerifications -= 1;
      });
  };

  pubsub.subscribe(GOSSIP_CAPABILITIES_TOPIC);
  pubsub.addEventListener("message", handler as (event: CustomEvent) => void);

  return () => {
    if (stopped) return;
    stopped = true;
    pubsub.removeEventListener("message", handler as (event: CustomEvent) => void);
    pubsub.unsubscribe(GOSSIP_CAPABILITIES_TOPIC);
  };
}

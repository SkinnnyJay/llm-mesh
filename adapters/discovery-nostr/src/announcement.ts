import {
  err,
  MeshErrorCode,
  ok,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import { z } from "zod";

/**
 * What a node says about itself on a Nostr relay: who it is, where to reach it,
 * and how long the claim is good for.
 *
 * Every field is a claim. A verified signature proves the announcement came
 * from the node id that owns `publicKey` and was not altered by a relay; it
 * proves nothing about what that node will actually do with a request, and
 * `trustProfile` is the announcer's own posture, not the reader's judgement.
 * Local policy still decides where work may run (invariants 2 and 3).
 */
const AnnouncementFields = {
  protocol: z.literal("mesh/1"),
  nodeId: z.string().min(1).max(128),
  /** HTTP(S) base url, or a libp2p multiaddr. Bounded: relays carry it. */
  baseUrl: z.string().min(1).max(512),
  trustProfile: z.enum(["owned", "public"]),
  issuedAtMs: z.number().int().positive(),
  expiresAtMs: z.number().int().positive(),
};

const SignedOnlyFields = {
  /** Ed25519 public key the reader re-derives `nodeId` from. */
  publicKey: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "publicKey must be 64 lowercase hex chars"),
};

function livesForwards<T extends { issuedAtMs: number; expiresAtMs: number }>(
  announcement: T,
): boolean {
  return announcement.expiresAtMs > announcement.issuedAtMs;
}

/** The bytes that get signed: everything except the signature itself. */
export const SignableNodeAnnouncementSchema = z
  .object({ ...AnnouncementFields, ...SignedOnlyFields })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export const SignedNodeAnnouncementSchema = z
  .object({
    ...AnnouncementFields,
    ...SignedOnlyFields,
    signature: z
      .string()
      .regex(/^[0-9a-f]{128}$/, "signature must be 128 lowercase hex chars"),
  })
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

/**
 * A node that has no signing identity can still say where it lives. Nothing
 * binds the claim to a key, so readers that require proof drop it.
 */
export const UnsignedNodeAnnouncementSchema = z
  .object(AnnouncementFields)
  .strict()
  .refine(livesForwards, "expiresAtMs must be after issuedAtMs");

export const NodeAnnouncementSchema = z.union([
  SignedNodeAnnouncementSchema,
  UnsignedNodeAnnouncementSchema,
]);

export type SignableNodeAnnouncement = z.infer<typeof SignableNodeAnnouncementSchema>;
export type SignedNodeAnnouncement = z.infer<typeof SignedNodeAnnouncementSchema>;
export type UnsignedNodeAnnouncement = z.infer<typeof UnsignedNodeAnnouncementSchema>;
export type NodeAnnouncement = SignedNodeAnnouncement | UnsignedNodeAnnouncement;

/** A peer read off a relay, plus whether its claim was cryptographically proven. */
export interface DiscoveredPeer {
  baseUrl: string;
  nodeId: string;
  /** The announcer's self-declared posture — never the reader's verdict. */
  trustProfile: "owned" | "public";
  /** True only when an Ed25519 signature bound `nodeId` to the signing key. */
  verified: boolean;
}

export function isSignedAnnouncement(
  announcement: NodeAnnouncement,
): announcement is SignedNodeAnnouncement {
  return "signature" in announcement;
}

/** Signs the canonical (JCS) bytes of the signable fields. Same construction as profiles and checkpoints. */
export async function signNodeAnnouncement(
  fields: Omit<SignableNodeAnnouncement, "publicKey" | "nodeId">,
  identity: IdentityProvider,
): Promise<SignedNodeAnnouncement> {
  const publicKey = await identity.getPublicKey();
  const signable: SignableNodeAnnouncement = {
    ...fields,
    nodeId: await identity.getNodeId(),
    publicKey: Buffer.from(publicKey).toString("hex"),
  };
  const signature = await identity.sign(canonicalBytes(signable));
  return { ...signable, signature: Buffer.from(signature).toString("hex") };
}

/** Serialises an announcement for the `content` field of a Nostr event. */
export function encodeNodeAnnouncement(announcement: NodeAnnouncement): string {
  return new TextDecoder().decode(canonicalBytes(announcement));
}

export interface VerifyAnnouncementOptions {
  nowMs?: number;
  /** Drop announcements that carry no Ed25519 signature. Default true. */
  requireSigned?: boolean;
}

/**
 * Parses relay `content` and decides whether to believe the identity in it.
 *
 * A relay is a dumb pipe that anyone can write to, so the only thing worth
 * checking is the mesh signature: `nodeId` has to re-derive from the public key
 * that signed the canonical bytes (ADR 0002). That still says nothing about
 * capability or trust — it says this address claim came from that key.
 */
export async function decodeAndVerifyNodeAnnouncement(
  content: string,
  options: VerifyAnnouncementOptions = {},
): Promise<Result<DiscoveredPeer, PublicMeshError>> {
  const { nowMs = Date.now(), requireSigned = true } = options;

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return err(publicError(MeshErrorCode.SchemaInvalid, "announcement is not json"));
  }

  const parsed = NodeAnnouncementSchema.safeParse(raw);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, "announcement failed schema"));
  }
  const announcement = parsed.data;

  if (nowMs >= announcement.expiresAtMs) {
    return err(publicError(MeshErrorCode.Expired, "announcement has expired"));
  }

  if (!isSignedAnnouncement(announcement)) {
    if (requireSigned) {
      return err(
        publicError(MeshErrorCode.InvalidSignature, "announcement is not signed"),
      );
    }
    return ok({
      baseUrl: announcement.baseUrl,
      nodeId: announcement.nodeId,
      trustProfile: announcement.trustProfile,
      verified: false,
    });
  }

  const { signature, ...signable } = announcement;
  const publicKeyBytes = Buffer.from(signable.publicKey, "hex");

  if ((await deriveNodeIdFromPublicKey(publicKeyBytes)) !== signable.nodeId) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "nodeId does not match publicKey"),
    );
  }

  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey("raw", publicKeyBytes, "Ed25519", false, [
      "verify",
    ]);
    valid = await crypto.subtle.verify(
      "Ed25519",
      key,
      Buffer.from(signature, "hex"),
      canonicalBytes(signable),
    );
  } catch {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "signature verification failed"),
    );
  }

  if (!valid) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "invalid announcement signature"),
    );
  }

  return ok({
    baseUrl: signable.baseUrl,
    nodeId: signable.nodeId,
    trustProfile: signable.trustProfile,
    verified: true,
  });
}

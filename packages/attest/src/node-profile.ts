import {
  err,
  ok,
  MeshErrorCode,
  publicError,
  type PublicMeshError,
  type Result,
} from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider } from "@mesh/identity";
import {
  MESH_PROTOCOL,
  SignableNodeProfileSchema,
  SignedNodeProfileSchema,
  buildSignableNodeProfile,
  canonicalNodeProfileBytes,
  type SignedNodeProfile,
} from "@mesh/protocol";
import { z } from "zod";

/** Matches the gossip capability record, so both paths age out together. */
export const DEFAULT_PROFILE_TTL_MS = 300_000;

const IssueNodeProfileOptionsSchema = z
  .object({
    identity: z.custom<IdentityProvider>(
      (value) => typeof value === "object" && value !== null,
      "identity must be an IdentityProvider",
    ),
    trustProfile: z.enum(["owned", "public"]),
    executors: z.array(z.string().min(1).max(64)).min(1).max(16),
    models: z.array(z.string().min(1).max(128)).max(32).optional(),
    ttlMs: z.number().int().positive().default(DEFAULT_PROFILE_TTL_MS),
    nowMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export type IssueNodeProfileOptions = z.input<typeof IssueNodeProfileOptionsSchema>;

/**
 * Signs the node's public self-description with its own Ed25519 key over JCS
 * canonical bytes — the same shape checkpoints, capability records, and
 * release manifests use.
 */
export async function issueNodeProfile(
  options: IssueNodeProfileOptions,
): Promise<SignedNodeProfile> {
  const { identity, trustProfile, executors, models, ttlMs, nowMs } =
    IssueNodeProfileOptionsSchema.parse(options);

  const issuedAtMs = nowMs ?? Date.now();
  const publicKey = await identity.getPublicKey();
  const signable = SignableNodeProfileSchema.parse({
    protocol: MESH_PROTOCOL,
    nodeId: await identity.getNodeId(),
    publicKey: Buffer.from(publicKey).toString("hex"),
    trustProfile,
    executors,
    ...(models === undefined ? {} : { models }),
    issuedAtMs,
    expiresAtMs: issuedAtMs + ttlMs,
  });
  const signature = await identity.sign(canonicalNodeProfileBytes(signable));

  return { ...signable, signature: Buffer.from(signature).toString("hex") };
}

/**
 * Checks a profile fetched from a peer: shape, expiry, that `nodeId` really is
 * the key that signed, and the signature itself. Needs no local identity —
 * anyone can verify a stranger's profile.
 */
export async function verifyNodeProfile(
  profile: unknown,
  nowMs: number = Date.now(),
): Promise<Result<SignedNodeProfile, PublicMeshError>> {
  const parsed = SignedNodeProfileSchema.safeParse(profile);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, parsed.error.message));
  }

  if (nowMs >= parsed.data.expiresAtMs) {
    return err(publicError(MeshErrorCode.Expired, "node profile has expired"));
  }

  const publicKey = Buffer.from(parsed.data.publicKey, "hex");
  // The node id is a claim until it is re-derived from the key that signed.
  if ((await deriveNodeIdFromPublicKey(publicKey)) !== parsed.data.nodeId) {
    return err(
      publicError(
        MeshErrorCode.InvalidSignature,
        "nodeId does not match publicKey",
      ),
    );
  }

  const message = canonicalNodeProfileBytes(buildSignableNodeProfile(parsed.data));
  const signature = Buffer.from(parsed.data.signature, "hex");

  let valid: boolean;
  try {
    const verifyKey = await crypto.subtle.importKey(
      "raw",
      publicKey,
      "Ed25519",
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify("Ed25519", verifyKey, signature, message);
  } catch {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "signature verification failed"),
    );
  }

  if (!valid) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "signature does not match profile"),
    );
  }

  return ok(parsed.data);
}

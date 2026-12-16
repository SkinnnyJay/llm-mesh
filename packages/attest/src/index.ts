import {
  err,
  MeshErrorCode,
  ok,
  type PublicMeshError,
  publicError,
  type Result,
} from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider, verifyEd25519 } from "@mesh/identity";
import { canonicalBytes } from "@mesh/protocol";
import { z } from "zod";

export {
  createSgxAttestationProvider,
  createTpmAttestationProvider,
} from "./hardware-attestation.js";
export {
  DEFAULT_PROFILE_TTL_MS,
  issueNodeProfile,
  verifyNodeProfile,
} from "./node-profile.js";
export type { SoftwareAttestationOptions } from "./software-attestation.js";
export { createSoftwareAttestationProvider } from "./software-attestation.js";

import { SignatureHexSchema } from "@mesh/protocol";

const MAX_PACKAGE_NAME_CHARS = 256;
const MAX_VERSION_CHARS = 128;
const MAX_SIGNER_ID_CHARS = 256;

export type { IssueNodeProfileOptions } from "./node-profile.js";

const ReleaseManifestSchema = z
  .object({
    version: z.literal(1),
    packageName: z.string().min(1).max(MAX_PACKAGE_NAME_CHARS),
    packageVersion: z.string().min(1).max(MAX_VERSION_CHARS),
    distSha256: z.string().regex(/^[0-9a-f]{64}$/, "distSha256 must be 64 lowercase hex chars"),
  })
  .strict();

const SignedManifestSchema = z
  .object({
    manifest: ReleaseManifestSchema,
    signerNodeId: z.string().min(1).max(MAX_SIGNER_ID_CHARS),
    signerPublicKeyHex: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "signerPublicKeyHex must be 64 lowercase hex chars"),
    signatureHex: SignatureHexSchema,
  })
  .strict();

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;
export type SignedManifest = z.infer<typeof SignedManifestSchema>;

export async function signManifest(
  identity: IdentityProvider,
  manifest: ReleaseManifest,
): Promise<SignedManifest> {
  const nodeId = await identity.getNodeId();
  const publicKey = await identity.getPublicKey();
  const message = canonicalBytes(manifest);
  const signature = await identity.sign(message);

  return {
    manifest,
    signerNodeId: nodeId,
    signerPublicKeyHex: Buffer.from(publicKey).toString("hex"),
    signatureHex: Buffer.from(signature).toString("hex"),
  };
}

export async function assertManifestMatchesDist(
  signed: unknown,
  distBytes: Uint8Array,
): Promise<Result<void, PublicMeshError>> {
  const parsed = SignedManifestSchema.safeParse(signed);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, parsed.error.message));
  }

  const hashBuffer = await crypto.subtle.digest("SHA-256", distBytes);
  const hashHex = Buffer.from(hashBuffer).toString("hex");

  if (hashHex !== parsed.data.manifest.distSha256) {
    return err(
      publicError(
        MeshErrorCode.InvalidSignature,
        `dist sha256 mismatch: manifest has ${parsed.data.manifest.distSha256}, got ${hashHex}`,
      ),
    );
  }

  return verifySignedManifest(parsed.data);
}

export async function verifySignedManifest(
  signed: unknown,
): Promise<Result<void, PublicMeshError>> {
  const parsed = SignedManifestSchema.safeParse(signed);
  if (!parsed.success) {
    return err(publicError(MeshErrorCode.SchemaInvalid, parsed.error.message));
  }

  const { manifest, signerNodeId, signerPublicKeyHex, signatureHex } = parsed.data;

  const publicKey = Buffer.from(signerPublicKeyHex, "hex");
  const signature = Buffer.from(signatureHex, "hex");
  const message = canonicalBytes(manifest);

  if ((await deriveNodeIdFromPublicKey(publicKey)) !== signerNodeId) {
    return err(
      publicError(MeshErrorCode.InvalidSignature, "signerNodeId does not match signerPublicKeyHex"),
    );
  }

  if (!(await verifyEd25519(publicKey, message, signature))) {
    return err(publicError(MeshErrorCode.InvalidSignature, "signature does not match manifest"));
  }

  return ok(undefined);
}

import { deriveNodeIdFromPublicKey, type IdentityProvider } from "@mesh/identity";
import {
  AttestationClaimsSchema,
  AttestationEvidenceSchema,
  MESH_PROTOCOL,
  SignableAttestationEvidenceSchema,
  buildSignableAttestationEvidence,
  canonicalAttestationEvidenceBytes,
  type AttestationProvider,
} from "@mesh/protocol";
import { z } from "zod";

const SoftwareAttestationOptionsSchema = z
  .object({
    identity: z.custom<IdentityProvider>(
      (value) => typeof value === "object" && value !== null,
      "identity must be an IdentityProvider",
    ),
    /** Merged over the platform claims this provider always reports. */
    claims: AttestationClaimsSchema.default({}),
  })
  .strict();

export type SoftwareAttestationOptions = z.input<
  typeof SoftwareAttestationOptionsSchema
>;

/**
 * Signs a self-report about the local runtime with the node's own Ed25519 key
 * (same JCS canonicalization as checkpoints and release manifests).
 *
 * A verified signature proves the evidence came from that node id and was not
 * altered. It does **not** prove the node runs the software it claims to —
 * only a hardware root of trust can do that, and none is wired up yet
 * (ADR 0004). Treat these claims as claims.
 */
export function createSoftwareAttestationProvider(
  options: SoftwareAttestationOptions,
): AttestationProvider {
  const { identity, claims } = SoftwareAttestationOptionsSchema.parse(options);

  return {
    async issue() {
      const publicKey = await identity.getPublicKey();
      const signable = SignableAttestationEvidenceSchema.parse({
        protocol: MESH_PROTOCOL,
        kind: "software",
        nodeId: await identity.getNodeId(),
        publicKey: Buffer.from(publicKey).toString("hex"),
        issuedAtMs: Date.now(),
        claims: {
          platform: `${process.platform}-${process.arch}`,
          nodeVersion: process.version,
          ...claims,
        },
      });
      const signature = await identity.sign(
        canonicalAttestationEvidenceBytes(signable),
      );

      return { ...signable, signature: Buffer.from(signature).toString("hex") };
    },

    async verify(evidence) {
      const parsed = AttestationEvidenceSchema.safeParse(evidence);
      if (!parsed.success || parsed.data.kind !== "software") {
        return false;
      }

      const publicKey = Buffer.from(parsed.data.publicKey, "hex");
      // The node id is a claim until it is re-derived from the key that signed.
      if ((await deriveNodeIdFromPublicKey(publicKey)) !== parsed.data.nodeId) {
        return false;
      }

      return identity.verify(
        publicKey,
        canonicalAttestationEvidenceBytes(
          buildSignableAttestationEvidence(parsed.data),
        ),
        Buffer.from(parsed.data.signature, "hex"),
      );
    },
  };
}

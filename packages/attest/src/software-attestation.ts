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
    /** Bound replay records; requests fail closed when the guard is full. */
    maxReplayEntries: z.number().int().positive().default(4_096),
  })
  .strict();

export type SoftwareAttestationOptions = z.input<
  typeof SoftwareAttestationOptionsSchema
>;

/** Key format for replay tracking: `nodeId:challenge`. */
function replayKey(nodeId: string, challenge: string): string {
  return `${nodeId}:${challenge}`;
}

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
  const { identity, claims, maxReplayEntries } = SoftwareAttestationOptionsSchema.parse(options);

  /**
   * In-memory replay guard: maps `nodeId:challenge` → expiry timestamp (ms).
   * Only populated when a `challenge` was bound into the evidence.
   */
  const seen = new Map<string, number>();

  function purgeExpired(nowMs: number): void {
    for (const [key, expiry] of seen) {
      if (expiry <= nowMs) seen.delete(key);
    }
  }

  return {
    async issue(issueOptions) {
      const challenge = issueOptions?.challenge;
      const signable = SignableAttestationEvidenceSchema.parse({
        protocol: MESH_PROTOCOL,
        kind: "software",
        nodeId: await identity.getNodeId(),
        publicKey: Buffer.from(await identity.getPublicKey()).toString("hex"),
        issuedAtMs: Date.now(),
        claims: {
          platform: `${process.platform}-${process.arch}`,
          nodeVersion: process.version,
          ...claims,
        },
        ...(challenge !== undefined ? { challenge } : {}),
      });
      const signature = await identity.sign(
        canonicalAttestationEvidenceBytes(signable),
      );

      return { ...signable, signature: Buffer.from(signature).toString("hex") };
    },

    async verify(evidence, verifyOptions) {
      const parsed = AttestationEvidenceSchema.safeParse(evidence);
      if (!parsed.success || parsed.data.kind !== "software") {
        return false;
      }

      const data = parsed.data;

      // Challenge check: if the caller expects one, the evidence must carry it
      // and it must match exactly.
      if (verifyOptions?.expectedChallenge !== undefined) {
        if (data.challenge !== verifyOptions.expectedChallenge) return false;
      }

      // Freshness check: if maxAgeMs is provided the evidence must be recent.
      if (verifyOptions?.maxAgeMs !== undefined) {
        if (Date.now() - data.issuedAtMs > verifyOptions.maxAgeMs) return false;
      }

      // Replay guard: a (nodeId, challenge) pair may only be verified once.
      // Advisory evidence issued without a challenge is not replay-tracked.
      if (data.challenge !== undefined) {
        const nowMs = Date.now();
        purgeExpired(nowMs);
        const key = replayKey(data.nodeId, data.challenge);
        if (seen.has(key)) return false;
        if (seen.size >= maxReplayEntries) return false;
        // Record with an expiry so the set does not grow unboundedly.
        const ttl = verifyOptions?.maxAgeMs ?? 300_000;
        seen.set(key, nowMs + ttl);
      }

      const publicKey = Buffer.from(data.publicKey, "hex");
      // The node id is a claim until it is re-derived from the key that signed.
      if ((await deriveNodeIdFromPublicKey(publicKey)) !== data.nodeId) {
        return false;
      }

      return identity.verify(
        publicKey,
        canonicalAttestationEvidenceBytes(
          buildSignableAttestationEvidence(data),
        ),
        Buffer.from(data.signature, "hex"),
      );
    },
  };
}

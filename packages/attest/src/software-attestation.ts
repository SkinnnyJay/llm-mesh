import { MS_PER_MINUTE } from "@mesh/domain";
import { deriveNodeIdFromPublicKey, type IdentityProvider, verifyEd25519 } from "@mesh/identity";
import {
  AttestationClaimsSchema,
  AttestationEvidenceSchema,
  type AttestationProvider,
  buildSignableAttestationEvidence,
  canonicalAttestationEvidenceBytes,
  MESH_PROTOCOL,
  SignableAttestationEvidenceSchema,
} from "@mesh/protocol";
import { z } from "zod";

const DEFAULT_MAX_REPLAY_ENTRIES = 4_096;
const DEFAULT_REPLAY_WINDOW_MINUTES = 5;
const DEFAULT_REPLAY_WINDOW_MS = DEFAULT_REPLAY_WINDOW_MINUTES * MS_PER_MINUTE;

const SoftwareAttestationOptionsSchema = z
  .object({
    identity: z
      .custom<IdentityProvider>(
        (value) => typeof value === "object" && value !== null,
        "identity must be an IdentityProvider",
      )
      .optional(),
    claims: AttestationClaimsSchema.default({}),
    maxReplayEntries: z.number().int().positive().default(DEFAULT_MAX_REPLAY_ENTRIES),
  })
  .strict();

export type SoftwareAttestationOptions = z.input<typeof SoftwareAttestationOptionsSchema>;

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

  const seen = new Map<string, number>();

  function purgeExpired(nowMs: number): void {
    for (const [key, expiry] of seen) {
      if (expiry <= nowMs) seen.delete(key);
    }
  }

  return {
    async issue(issueOptions) {
      if (identity === undefined) {
        throw new Error("software attestation: an identity is required to issue evidence");
      }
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
      const signature = await identity.sign(canonicalAttestationEvidenceBytes(signable));

      return { ...signable, signature: Buffer.from(signature).toString("hex") };
    },

    async verify(evidence, verifyOptions) {
      const parsed = AttestationEvidenceSchema.safeParse(evidence);
      if (!parsed.success || parsed.data.kind !== "software") {
        return false;
      }

      const data = parsed.data;

      if (verifyOptions?.expectedChallenge !== undefined) {
        if (data.challenge !== verifyOptions.expectedChallenge) return false;
      }

      if (verifyOptions?.maxAgeMs !== undefined) {
        if (Date.now() - data.issuedAtMs > verifyOptions.maxAgeMs) return false;
      }

      // Replay guard, cheap half: a (nodeId, challenge) pair may only PASS
      // verification once. Advisory evidence carries no challenge and is not
      // replay-tracked. The reject is cheap so it stays ahead of the signature
      // check; the *record* happens only after the evidence authenticates, or a
      // forged copy submitted first would burn the pair for the genuine one and
      // 4096 forgeries would fail-closed every challenge for the TTL.
      const nowMs = Date.now();
      const replay =
        data.challenge === undefined ? undefined : replayKey(data.nodeId, data.challenge);
      if (replay !== undefined) {
        purgeExpired(nowMs);
        if (seen.has(replay)) return false;
      }

      const publicKey = Buffer.from(data.publicKey, "hex");
      if ((await deriveNodeIdFromPublicKey(publicKey)) !== data.nodeId) {
        return false;
      }

      const authentic = await verifyEd25519(
        publicKey,
        canonicalAttestationEvidenceBytes(buildSignableAttestationEvidence(data)),
        Buffer.from(data.signature, "hex"),
      );
      if (!authentic) return false;

      if (replay !== undefined) {
        if (seen.size >= maxReplayEntries) return false;
        seen.set(replay, nowMs + (verifyOptions?.maxAgeMs ?? DEFAULT_REPLAY_WINDOW_MS));
      }

      return true;
    },
  };
}

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createIdentityFromSeed,
  deriveNodeIdFromPublicKey,
  verifyEd25519,
} from "@mesh/identity";
import { describe, expect, it } from "vitest";
import {
  AttestationEvidenceSchema,
  ChatRequestPayloadSchema,
  computePolicyDigest,
  EnvelopeSchema,
  SessionCheckpointSchema,
  buildSignableAttestationEvidence,
  buildSignableCheckpoint,
  buildSignableEnvelope,
  canonicalAttestationEvidenceBytes,
  canonicalCheckpointBytes,
  canonicalJson,
} from "../../src/index.js";

/**
 * Locked wire goldens for a second language to verify against (invariant 10).
 * Seed and timestamps are fixed so signatures stay bit-stable across rewrites
 * of the TypeScript helpers — if canonicalization or signable stripping drifts,
 * these fail loud.
 */
const fixture = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "wire-v1.json"),
    "utf8",
  ),
) as {
  seedHex: string;
  envelopeCanonical: string;
  checkpointCanonical: string;
  attestationCanonical: string;
  envelope: unknown;
  checkpoint: unknown;
  attestation: unknown;
};

describe("wire goldens v1", () => {
  it("locks canonical signable bytes for envelope, checkpoint, and attestation", () => {
    const envelope = EnvelopeSchema.parse(fixture.envelope);
    const checkpoint = SessionCheckpointSchema.parse(fixture.checkpoint);
    const attestation = AttestationEvidenceSchema.parse(fixture.attestation);

    expect(canonicalJson(buildSignableEnvelope(envelope))).toBe(
      fixture.envelopeCanonical,
    );
    expect(
      new TextDecoder().decode(
        canonicalCheckpointBytes(buildSignableCheckpoint(checkpoint)),
      ),
    ).toBe(fixture.checkpointCanonical);
    expect(
      new TextDecoder().decode(
        canonicalAttestationEvidenceBytes(
          buildSignableAttestationEvidence(attestation),
        ),
      ),
    ).toBe(fixture.attestationCanonical);
  });

  it("verifies golden signatures against the locked seed", async () => {
    const identity = await createIdentityFromSeed(
      Buffer.from(fixture.seedHex, "hex"),
    );
    const envelope = EnvelopeSchema.parse(fixture.envelope);
    const checkpoint = SessionCheckpointSchema.parse(fixture.checkpoint);
    const attestation = AttestationEvidenceSchema.parse(fixture.attestation);

    expect(
      await verifyEd25519(
        Buffer.from(envelope.senderPublicKey, "hex"),
        new TextEncoder().encode(fixture.envelopeCanonical),
        Buffer.from(envelope.signature!, "hex"),
      ),
    ).toBe(true);

    expect(
      await verifyEd25519(
        Buffer.from(checkpoint.issuerPublicKey, "hex"),
        new TextEncoder().encode(fixture.checkpointCanonical),
        Buffer.from(checkpoint.signature, "hex"),
      ),
    ).toBe(true);

    expect(
      await verifyEd25519(
        Buffer.from(attestation.publicKey, "hex"),
        new TextEncoder().encode(fixture.attestationCanonical),
        Buffer.from(attestation.signature, "hex"),
      ),
    ).toBe(true);
  });

  it("detects a flipped claim as an invalid signature (not a schema change)", async () => {
    const identity = await createIdentityFromSeed(
      Buffer.from(fixture.seedHex, "hex"),
    );
    const attestation = AttestationEvidenceSchema.parse(fixture.attestation);
    const tampered = {
      ...attestation,
      claims: { ...attestation.claims, platform: "hostile" },
    };
    const bytes = canonicalAttestationEvidenceBytes(
      buildSignableAttestationEvidence(tampered),
    );
    expect(
      await verifyEd25519(
        Buffer.from(attestation.publicKey, "hex"),
        bytes,
        Buffer.from(attestation.signature, "hex"),
      ),
    ).toBe(false);
  });
});

describe("wire goldens v1 — self-consistency", () => {
  // The fixture is the cross-language contract, so every scalar in it should
  // derive from something else in it. These three used to be asserted by fiat:
  // nodeId and publicKey were read by nothing, and policyDigest was a constant
  // with no preimage — the envelope carried no `policy` at all.
  it("derives nodeId from the published public key", async () => {
    await expect(
      deriveNodeIdFromPublicKey(Buffer.from(fixture.publicKey, "hex")),
    ).resolves.toBe(fixture.nodeId);
  });

  it("carries a payload a node will actually admit", () => {
    const envelope = EnvelopeSchema.parse(fixture.envelope);

    expect(ChatRequestPayloadSchema.safeParse(envelope.payload).success).toBe(true);
  });

  it("binds policyDigest to the policy as it travels on the wire", async () => {
    const envelope = EnvelopeSchema.parse(fixture.envelope);
    const { policy } = envelope.payload as { policy: unknown };

    await expect(computePolicyDigest(policy)).resolves.toBe(envelope.policyDigest);
    expect(envelope.policyDigest).toBe(fixture.policyDigest);
  });
});

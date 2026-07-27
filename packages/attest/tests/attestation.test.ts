import { describe, expect, it } from "vitest";
import { createWebCryptoIdentity } from "@mesh/identity";
import {
  createSgxAttestationProvider,
  createSoftwareAttestationProvider,
  createTpmAttestationProvider,
} from "@mesh/attest";

async function provider(claims?: Record<string, string>) {
  const identity = await createWebCryptoIdentity();
  return createSoftwareAttestationProvider({
    identity,
    ...(claims === undefined ? {} : { claims }),
  });
}

describe("createSoftwareAttestationProvider", () => {
  it("issues evidence bound to the signing node id, and verifies it", async () => {
    const identity = await createWebCryptoIdentity();
    const attestation = createSoftwareAttestationProvider({ identity });

    const evidence = await attestation.issue();

    expect(evidence.kind).toBe("software");
    expect(evidence.nodeId).toBe(await identity.getNodeId());
    expect(evidence.publicKey).toBe(
      Buffer.from(await identity.getPublicKey()).toString("hex"),
    );
    expect(await attestation.verify(evidence)).toBe(true);
  });

  it("reports platform claims and merges caller claims over them", async () => {
    const attestation = await provider({ executor: "fake", platform: "custom" });

    const { claims } = await attestation.issue();

    expect(claims.executor).toBe("fake");
    expect(claims.platform).toBe("custom");
    expect(claims.nodeVersion).toBe(process.version);
  });

  it("rejects a tampered claim", async () => {
    const attestation = await provider({ executor: "fake" });
    const evidence = await attestation.issue();

    const tampered = {
      ...evidence,
      claims: { ...evidence.claims, executor: "ollama" },
    };

    expect(await attestation.verify(tampered)).toBe(false);
  });

  it("rejects evidence backdated after signing", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    expect(await attestation.verify({ ...evidence, issuedAtMs: 0 })).toBe(false);
  });

  // The node id is what an allowlist keys on, so it must be re-derived from
  // the key that actually signed rather than taken at face value.
  it("rejects a nodeId that does not match the signing key", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    const relabelled = { ...evidence, nodeId: "node_00000000000000000000000000000000" };

    expect(await attestation.verify(relabelled)).toBe(false);
  });

  it("rejects evidence re-signed under a different key", async () => {
    const attacker = await createWebCryptoIdentity();
    const attackerAttestation = createSoftwareAttestationProvider({ identity: attacker });
    const victim = await createWebCryptoIdentity();
    const forged = {
      ...(await attackerAttestation.issue()),
      nodeId: await victim.getNodeId(),
      publicKey: Buffer.from(await victim.getPublicKey()).toString("hex"),
    };

    expect(await attackerAttestation.verify(forged)).toBe(false);
  });

  it("rejects evidence that fails schema validation", async () => {
    const attestation = await provider();

    expect(await attestation.verify({ notEvidence: true })).toBe(false);
    expect(await attestation.verify(null)).toBe(false);
    const evidence = await attestation.issue();
    expect(await attestation.verify({ ...evidence, extra: "field" })).toBe(false);
  });

  // Hardware evidence needs a hardware verifier; the software backend must not
  // wave through a quote it cannot check.
  it("rejects evidence claiming a hardware kind", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    expect(await attestation.verify({ ...evidence, kind: "tpm" })).toBe(false);
  });

  it("rejects claims outside the schema bounds", async () => {
    const identity = await createWebCryptoIdentity();

    expect(() =>
      createSoftwareAttestationProvider({ identity, claims: { model: "a".repeat(513) } }),
    ).toThrow();
  });
});

describe("hardware attestation backends", () => {
  it("tpm is reserved and not implemented", () => {
    expect(() => createTpmAttestationProvider()).toThrow(/not implemented/);
  });

  it("sgx is reserved and not implemented", () => {
    expect(() => createSgxAttestationProvider()).toThrow(/not implemented/);
  });
});

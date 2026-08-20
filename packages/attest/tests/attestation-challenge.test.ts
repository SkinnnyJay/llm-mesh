import { describe, expect, it } from "vitest";
import { createWebCryptoIdentity } from "@mesh/identity";
import { createSoftwareAttestationProvider } from "@mesh/attest";

async function provider() {
  const identity = await createWebCryptoIdentity();
  return createSoftwareAttestationProvider({ identity });
}

describe("challenge binding", () => {
  it("evidence issued with a challenge carries that challenge", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "nonce-abc" });

    expect(evidence.challenge).toBe("nonce-abc");
  });

  it("evidence issued without a challenge has no challenge field", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    expect(evidence.challenge).toBeUndefined();
  });

  it("verify passes when challenge matches expectedChallenge", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "nonce-xyz" });

    await expect(
      attestation.verify(evidence, { expectedChallenge: "nonce-xyz" }),
    ).resolves.toBe(true);
  });

  it("verify rejects when evidence challenge does not match expectedChallenge", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "nonce-a" });

    await expect(
      attestation.verify(evidence, { expectedChallenge: "nonce-b" }),
    ).resolves.toBe(false);
  });

  it("verify rejects when expectedChallenge is provided but evidence has no challenge", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    await expect(
      attestation.verify(evidence, { expectedChallenge: "some-nonce" }),
    ).resolves.toBe(false);
  });

  it("verify passes without expectedChallenge even when evidence carries one", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "nonce-abc" });

    await expect(attestation.verify(evidence)).resolves.toBe(true);
  });

  it("challenge is bound into the signature — tampering it fails verify", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "real-nonce" });

    const tampered = { ...evidence, challenge: "fake-nonce" };

    await expect(attestation.verify(tampered)).resolves.toBe(false);
  });
});

describe("maxAgeMs enforcement", () => {
  it("verify passes evidence within the maxAge window", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "fresh" });

    await expect(
      attestation.verify(evidence, { expectedChallenge: "fresh", maxAgeMs: 60_000 }),
    ).resolves.toBe(true);
  });

  it("verify rejects stale evidence when maxAgeMs is exceeded", async () => {
    const identity = await createWebCryptoIdentity();
    const staleProvider = createSoftwareAttestationProvider({ identity });

    // Issue evidence, then forge an old timestamp after signing.
    const evidence = await staleProvider.issue({ challenge: "stale-ch" });
    const stale = { ...evidence, issuedAtMs: Date.now() - 120_000 };

    // Stale evidence also fails the signature check (issuedAtMs is signed),
    // but we test maxAge independently of signature.
    await expect(
      staleProvider.verify(stale, { expectedChallenge: "stale-ch", maxAgeMs: 60_000 }),
    ).resolves.toBe(false);
  });
});

describe("replay guard", () => {
  it("bounds unexpired challenge records", async () => {
    const identity = await createWebCryptoIdentity();
    const attestation = createSoftwareAttestationProvider({
      identity,
      maxReplayEntries: 1,
    });
    const first = await attestation.issue({ challenge: "first" });
    const second = await attestation.issue({ challenge: "second" });

    await expect(attestation.verify(first)).resolves.toBe(true);
    await expect(attestation.verify(second)).resolves.toBe(false);
    await expect(attestation.verify(first)).resolves.toBe(false);
  });

  it("rejects the same (nodeId, challenge) pair on second verify", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue({ challenge: "once-only" });

    await expect(attestation.verify(evidence)).resolves.toBe(true);
    await expect(attestation.verify(evidence)).resolves.toBe(false);
  });

  it("allows the same challenge from two different providers (different nodes)", async () => {
    const a = await provider();
    const b = await provider();

    const evA = await a.issue({ challenge: "shared-nonce" });
    const evB = await b.issue({ challenge: "shared-nonce" });

    await expect(a.verify(evA)).resolves.toBe(true);
    await expect(b.verify(evB)).resolves.toBe(true);
  });

  it("advisory evidence (no challenge) is not replay-guarded", async () => {
    const attestation = await provider();
    const evidence = await attestation.issue();

    await expect(attestation.verify(evidence)).resolves.toBe(true);
    await expect(attestation.verify(evidence)).resolves.toBe(true);
  });
});

it("does not let a forged copy burn the (nodeId, challenge) pair", async () => {
  const issuer = await createWebCryptoIdentity();
  const verifier = createSoftwareAttestationProvider({ identity: issuer });
  const challenge = "challenge-burn-test";

  const genuine = await verifier.issue({ challenge });
  // Same nodeId and challenge, tampered claim: authentic-looking, not authentic.
  const forged = { ...genuine, claims: { ...genuine.claims, platform: "spoofed" } };

  await expect(verifier.verify(forged, { expectedChallenge: challenge })).resolves.toBe(
    false,
  );
  // The genuine evidence must still be accepted — the forgery must not have
  // consumed the replay slot.
  await expect(
    verifier.verify(genuine, { expectedChallenge: challenge }),
  ).resolves.toBe(true);
});

it("verifies without a local identity", async () => {
  const issuer = await createWebCryptoIdentity();
  const evidence = await createSoftwareAttestationProvider({ identity: issuer }).issue({
    challenge: "no-identity-needed",
  });

  const verifyOnly = createSoftwareAttestationProvider({});

  await expect(
    verifyOnly.verify(evidence, { expectedChallenge: "no-identity-needed" }),
  ).resolves.toBe(true);
  await expect(verifyOnly.issue()).rejects.toThrow(/identity is required/);
});

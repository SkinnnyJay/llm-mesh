import { DEFAULT_PROFILE_TTL_MS, issueNodeProfile, verifyNodeProfile } from "@mesh/attest";
import { MeshErrorCode } from "@mesh/domain";
import { createWebCryptoIdentity } from "@mesh/identity";
import { describe, expect, it, vi } from "vitest";

async function issue(overrides: Partial<Parameters<typeof issueNodeProfile>[0]> = {}) {
  const identity = await createWebCryptoIdentity();
  return issueNodeProfile({
    identity,
    trustProfile: "owned",
    executors: ["fake"],
    ...overrides,
  });
}

describe("issueNodeProfile", () => {
  it("binds the profile to the key that signed it, and verifies", async () => {
    const identity = await createWebCryptoIdentity();

    const profile = await issueNodeProfile({
      identity,
      trustProfile: "public",
      executors: ["ollama"],
      models: ["llama3.2"],
      nowMs: 1_000,
    });

    expect(profile.protocol).toBe("mesh/1");
    expect(profile.nodeId).toBe(await identity.getNodeId());
    expect(profile.publicKey).toBe(Buffer.from(await identity.getPublicKey()).toString("hex"));
    expect(profile.trustProfile).toBe("public");
    expect(profile.models).toEqual(["llama3.2"]);
    expect(profile.expiresAtMs).toBe(1_000 + DEFAULT_PROFILE_TTL_MS);
    await expect(verifyNodeProfile(profile, 1_000)).resolves.toMatchObject({ ok: true });
  });

  it("carries no peerId or transport address", async () => {
    const profile = await issue();

    expect(Object.keys(profile).sort()).toEqual([
      "executors",
      "expiresAtMs",
      "issuedAtMs",
      "nodeId",
      "protocol",
      "publicKey",
      "signature",
      "trustProfile",
    ]);
  });

  it("omits models entirely when the node advertises none", async () => {
    const profile = await issue();

    expect("models" in profile).toBe(false);
  });

  it("rejects a model name over the wire limit before using the identity", async () => {
    const identity = await createWebCryptoIdentity();
    const getPublicKey = vi.spyOn(identity, "getPublicKey");

    await expect(
      issueNodeProfile({
        identity,
        trustProfile: "owned",
        executors: ["fake"],
        models: ["m".repeat(129)],
      }),
    ).rejects.toThrow();
    expect(getPublicKey).not.toHaveBeenCalled();
  });

  it("rejects an empty executor list", async () => {
    const identity = await createWebCryptoIdentity();

    await expect(
      issueNodeProfile({ identity, trustProfile: "owned", executors: [] }),
    ).rejects.toThrow();
  });
});

describe("verifyNodeProfile", () => {
  it("rejects a tampered executor list", async () => {
    const profile = await issue();

    const result = await verifyNodeProfile({ ...profile, executors: ["ollama"] });

    expect(result).toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("rejects a profile relabelled with someone else's trust posture", async () => {
    const profile = await issue({ trustProfile: "public" });

    const result = await verifyNodeProfile({ ...profile, trustProfile: "owned" });

    expect(result).toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("rejects a nodeId that does not match the signing key", async () => {
    const profile = await issue();

    const result = await verifyNodeProfile({
      ...profile,
      nodeId: "node_00000000000000000000000000000000",
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("rejects a profile re-labelled with a victim's key", async () => {
    const attacker = await createWebCryptoIdentity();
    const victim = await createWebCryptoIdentity();
    const forged = {
      ...(await issueNodeProfile({
        identity: attacker,
        trustProfile: "owned",
        executors: ["fake"],
      })),
      nodeId: await victim.getNodeId(),
      publicKey: Buffer.from(await victim.getPublicKey()).toString("hex"),
    };

    const result = await verifyNodeProfile(forged);

    expect(result).toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.InvalidSignature },
    });
  });

  it("rejects a profile past its expiry", async () => {
    const profile = await issue({ nowMs: 0, ttlMs: 1_000 });

    await expect(verifyNodeProfile(profile, 999)).resolves.toMatchObject({ ok: true });
    await expect(verifyNodeProfile(profile, 1_000)).resolves.toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.Expired },
    });
  });

  it("rejects malformed input", async () => {
    const profile = await issue();

    for (const bad of [null, { notAProfile: true }, { ...profile, extra: "field" }]) {
      await expect(verifyNodeProfile(bad)).resolves.toMatchObject({
        ok: false,
        error: { code: MeshErrorCode.SchemaInvalid },
      });
    }
  });

  it("rejects a profile that expires before it was issued", async () => {
    const profile = await issue();

    const result = await verifyNodeProfile({
      ...profile,
      expiresAtMs: profile.issuedAtMs,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: MeshErrorCode.SchemaInvalid },
    });
  });
});

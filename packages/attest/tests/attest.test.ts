import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { createWebCryptoIdentity } from "@mesh/identity";
import { assertManifestMatchesDist, signManifest, verifySignedManifest, type ReleaseManifest } from "@mesh/attest";

const validManifest: ReleaseManifest = {
  version: 1,
  packageName: "@mesh/node-core",
  packageVersion: "1.2.3",
  distSha256: "a".repeat(64),
};

describe("signManifest + verifySignedManifest", () => {
  it("sign then verify succeeds", async () => {
    const identity = await createWebCryptoIdentity();
    const signed = await signManifest(identity, validManifest);
    const result = await verifySignedManifest(signed);
    expect(result.ok).toBe(true);
  });

  it("tampered distSha256 fails INVALID_SIGNATURE", async () => {
    const identity = await createWebCryptoIdentity();
    const signed = await signManifest(identity, validManifest);
    const tampered = {
      ...signed,
      manifest: { ...signed.manifest, distSha256: "b".repeat(64) },
    };
    const result = await verifySignedManifest(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
    }
  });

  it("garbage schema fails SCHEMA_INVALID", async () => {
    const result = await verifySignedManifest({ notAManifest: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("SCHEMA_INVALID");
    }
  });

  // `signerNodeId` is what an allowlist would key on, so it has to be derived
  // from the key that actually signed rather than taken at face value.
  it("a signerNodeId that does not match the signing key fails INVALID_SIGNATURE", async () => {
    const identity = await createWebCryptoIdentity();
    const signed = await signManifest(identity, validManifest);

    const result = await verifySignedManifest({
      ...signed,
      signerNodeId: "node_0000000000000000000000000000000",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
    }
  });
});

describe("assertManifestMatchesDist", () => {
  function sha256Hex(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
  }

  it("matching dist bytes passes signature check", async () => {
    const identity = await createWebCryptoIdentity();
    const distBytes = Buffer.from("hello world");
    const manifest: ReleaseManifest = {
      version: 1,
      packageName: "@mesh/node-core",
      packageVersion: "0.0.1",
      distSha256: sha256Hex(distBytes),
    };
    const signed = await signManifest(identity, manifest);
    const result = await assertManifestMatchesDist(signed, distBytes);
    expect(result.ok).toBe(true);
  });

  it("wrong dist bytes fails INVALID_SIGNATURE", async () => {
    const identity = await createWebCryptoIdentity();
    const distBytes = Buffer.from("hello world");
    const manifest: ReleaseManifest = {
      version: 1,
      packageName: "@mesh/node-core",
      packageVersion: "0.0.1",
      distSha256: sha256Hex(distBytes),
    };
    const signed = await signManifest(identity, manifest);
    const wrong = Buffer.from("different content");
    const result = await assertManifestMatchesDist(signed, wrong);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
    }
  });

  it("garbage schema fails SCHEMA_INVALID", async () => {
    const result = await assertManifestMatchesDist({ bad: true }, Buffer.from("x"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("SCHEMA_INVALID");
    }
  });
});

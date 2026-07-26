import { describe, it, expect } from "vitest";
import { createWebCryptoIdentity } from "@mesh/identity";
import { signManifest, verifySignedManifest, type ReleaseManifest } from "@mesh/attest";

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
});

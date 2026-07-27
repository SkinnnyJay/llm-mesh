import { createIdentityFromSeed } from "@mesh/identity";
import { describe, expect, it } from "vitest";
import {
  decodeAndVerifyCapabilityRecord,
  encodeCapabilityRecord,
  signCapabilityRecord,
  verifyCapabilityRecord,
  type CapabilityRecord,
  type SignableCapabilityRecord,
} from "../src/gossip.js";

const SEED_A = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SEED_B = Uint8Array.from({ length: 32 }, (_, i) => i + 51);
const NOW_MS = 1_000_000;
const FUTURE_MS = NOW_MS + 300_000;

function makeSignable(overrides?: Partial<SignableCapabilityRecord>): SignableCapabilityRecord {
  return {
    protocol: "mesh/1",
    nodeId: "node_abc123",
    peerId: "12D3KooWTest",
    executors: ["fake"],
    trustProfile: "owned",
    issuedAtMs: NOW_MS,
    expiresAtMs: FUTURE_MS,
    publicKeyHex: "00".repeat(32),
    ...overrides,
  };
}

describe("signCapabilityRecord + verifyCapabilityRecord", () => {
  it("sign then verify succeeds", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const pubKeyHex = Buffer.from(await identity.getPublicKey()).toString("hex");
    const nodeId = await identity.getNodeId();

    const signable = makeSignable({ publicKeyHex: pubKeyHex, nodeId });
    const record = await signCapabilityRecord(signable, identity);

    const result = await verifyCapabilityRecord(record, NOW_MS);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.nodeId).toBe(nodeId);
      expect(result.value.executors).toEqual(["fake"]);
    }
  });

  it("tampered executors → INVALID_SIGNATURE", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const pubKeyHex = Buffer.from(await identity.getPublicKey()).toString("hex");

    const signable = makeSignable({ publicKeyHex: pubKeyHex });
    const record = await signCapabilityRecord(signable, identity);

    const tampered: CapabilityRecord = { ...record, executors: ["ollama", "injected"] };
    const result = await verifyCapabilityRecord(tampered, NOW_MS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
    }
  });

  it("expired record → EXPIRED", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const pubKeyHex = Buffer.from(await identity.getPublicKey()).toString("hex");

    const signable = makeSignable({
      publicKeyHex: pubKeyHex,
      issuedAtMs: 0,
      expiresAtMs: 500,
    });
    const record = await signCapabilityRecord(signable, identity);

    const result = await verifyCapabilityRecord(record, 501);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("EXPIRED");
    }
  });

  it("decodeAndVerifyCapabilityRecord round-trips through bytes", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const pubKeyHex = Buffer.from(await identity.getPublicKey()).toString("hex");

    const record = await signCapabilityRecord(makeSignable({ publicKeyHex: pubKeyHex }), identity);
    const bytes = encodeCapabilityRecord(record);
    const decoded = await decodeAndVerifyCapabilityRecord(bytes, NOW_MS);

    expect(decoded).not.toBeNull();
    expect(decoded?.nodeId).toBe(record.nodeId);
  });

  it("decodeAndVerifyCapabilityRecord drops tampered bytes", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const pubKeyHex = Buffer.from(await identity.getPublicKey()).toString("hex");

    const record = await signCapabilityRecord(makeSignable({ publicKeyHex: pubKeyHex }), identity);
    const tampered: CapabilityRecord = { ...record, trustProfile: "attested" };
    const bytes = encodeCapabilityRecord(tampered);

    const decoded = await decodeAndVerifyCapabilityRecord(bytes, NOW_MS);
    expect(decoded).toBeNull();
  });
});

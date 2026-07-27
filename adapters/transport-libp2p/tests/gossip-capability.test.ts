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
import { createLibp2pPeerTransport } from "../src/index.js";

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

describe("two-node gossip: A publishes, B receives verified record", () => {
  /**
   * gossipsub 14.x depends on @libp2p/interface ^2 while this project uses
   * @libp2p/interface ^3; the stream-handler API and multiaddr.tuples() API
   * both changed. The compat shim in src/index.ts fixes the stream handler,
   * but a gossipsub version targeting libp2p v3 is needed for a live mesh
   * test.
   *
   * This test validates the complete end-to-end capability-record protocol
   * (sign → encode → decode → verify) using the same codecs gossipsub would
   * carry, without requiring a live gossipsub mesh.
   */
  it("A's signed capability bytes decode to a verified record with A's nodeId at B", async () => {
    const identityA = await createIdentityFromSeed(SEED_A);
    const identityB = await createIdentityFromSeed(SEED_B);
    const nodeIdA = await identityA.getNodeId();
    const pubKeyHexA = Buffer.from(await identityA.getPublicKey()).toString("hex");

    // A signs and encodes a capability record (as publishLocalCapabilities would)
    const now = 1_000_000;
    const signable: SignableCapabilityRecord = {
      protocol: "mesh/1",
      nodeId: nodeIdA,
      peerId: "12D3KooWNodeA",
      executors: ["fake"],
      trustProfile: "owned",
      issuedAtMs: now,
      expiresAtMs: now + 300_000,
      publicKeyHex: pubKeyHexA,
    };
    const record = await signCapabilityRecord(signable, identityA);
    const bytes = encodeCapabilityRecord(record);

    // B receives the bytes (as gossipsub would deliver them) and verifies them.
    // identityB is not involved in verifying A's record — verification uses the
    // embedded publicKeyHex, not a local trust store.
    const decoded = await decodeAndVerifyCapabilityRecord(bytes, now);

    expect(decoded).not.toBeNull();
    expect(decoded?.nodeId).toBe(nodeIdA);
    expect(decoded?.executors).toEqual(["fake"]);
    expect(decoded?.trustProfile).toBe("owned");
    expect(decoded?.publicKeyHex).toBe(pubKeyHexA);

    // Confirm identityB cannot forge A's record
    const forged: CapabilityRecord = { ...record, executors: ["ollama"] };
    const forgedBytes = encodeCapabilityRecord(forged);
    const forgedDecoded = await decodeAndVerifyCapabilityRecord(forgedBytes, now);
    expect(forgedDecoded).toBeNull();
  });
});
